import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { answerOf, clayx } from "../clay/clayx.ts";
import { writeSignedRecord } from "./artifacts.ts";
import { audiencesStart, draftFacts, draftRoutes, type ReadJson, ruleNames } from "./draft-reach.ts";
import { type Factory, loadClient } from "./factory.ts";
import { nowIso, sha256 } from "./fsutil.ts";
import { goLiveEdits, literal, nodeFacts, nodeReach, runModeErrors } from "./golive.ts";
import { canonical, verifyRecord } from "./integrity.ts";
import { type JudgedStep, type LeavingStep, readLedger } from "./ledger.ts";
import { type LiveStep, liveSteps, type Off, onlyLive } from "./made-guard.ts";
import { lostLines } from "./spent-record.ts";
import { oneLineOf } from "./open-settings.ts";
import { clayPassing, type Passing } from "./passing.ts";
import { inputs } from "./pins.ts";
import { buildsFunction } from "./pipeline.ts";
import { changeCommand } from "./questions.ts";
import { loadPlay, playDir, type PlayRef, refString } from "./play.ts";
import { stepKey } from "./plan-graph.ts";
import { keyWords, readings } from "./numbers.ts";
import { type BuiltStep, type BuiltSteps, ELSEWHERE, placeSort } from "./plan-match.ts";
import { answered } from "./read-only-functions.ts";
import { secretsIn } from "./secrets.ts";
import type { PlayState } from "./schemas.ts";
import { shownSnapshot } from "./snapshot.ts";
import { passingOf } from "./wait-out.ts";

/**
 * The steps a person has to look at before they approve Gate B, and try first after publishing (ORCHID-752): one list,
 * for Gate B and for ops.md's "First live check".
 *
 * It starts from what is true now: every step of the draft that may write or send, with golive.md's edits in, read from
 * Clay when the list is made (liveSteps). The play's tests only add to it: what already ran, and what has changed since.
 * They take one kind of step off it: a write to Clay's own Audiences that a test ran as it is now, while nothing live
 * starts from Audiences. A step that may act outside Clay is never taken off, whatever was tested.
 *
 * Clay is read when a play reaches Gate B, when a person opens a review of it, and when it is approved. Each reading has
 * a fingerprint of what matters for the decision (fingerprintOf). It is part of the hash a review shows, so an approval
 * covers what that person saw and nothing else. A pane that only watches never reads Clay, and changes nothing here.
 */

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");

/** How often a step ran in tests. */
interface Ran {
  /** Test rows whose run got to it. */
  rows: number;
  /** Tests that ran it without a test row: a test of one step, or a run on typed inputs. */
  alone: number;
}

export interface GateStep {
  id: string;
  name: string;
  /** What it does now, after its name. None when it is no longer in the draft, or writes nothing now. */
  why?: string;
  writes?: true;
  audiences?: true;
  /** What it saves there can start something else that is live, and that may act outside Clay. */
  starts?: true;
  /** Whether it runs once live; null when that couldn't be read. */
  live?: boolean | null;
  /** It stays off once the play is live: StaysOff says why. */
  off?: true;
  /** What the body of its call to a web address says of the mode once live, when that is "test". */
  testBody?: string;
  /** Tests that may have run it for real: nothing was known to hold it off. */
  ran?: Ran;
  /** Tests the guard let run because it stayed inside Clay then. */
  tested?: Ran;
  /** What has changed since those, as the start of a sentence: `the function behind it (t_1) has changed since`. */
  changed?: string;
  /** What is behind it changed since it was last checked for a test, or since the play reached Gate B, as a sentence. */
  moved?: string;
  /** Those tests were run by a gw that didn't keep what the step was. */
  unrecorded?: true;
  /** It saves to Audiences, and in the tests it completed without changing anything on a record: why. */
  unprovenSave?: string;
  /** Its tests ran it as it is now, and don't prove every save inside the function it calls: what is missing. */
  untestedInside?: string;
  /** It is known to send or write outside Clay now, and wasn't when a test was last checked. */
  began?: true;
  /** What it was when it ran, when that is worth saying: it sent then, or it isn't listed now. */
  past?: { why: string; sends?: true };
  /** It may have run in a test Greenware can't see. */
  maybe?: true;
  gone?: true;
}

/** A step that may send or write and that stays off once the play is live. */
export interface StaysOff extends Off {
  id: string;
  name: string;
  /** The run mode keeps it off, which nobody can mean, and it is known to send or write: such a draft is never published. */
  never?: string;
  /** The step that calls the function it is in. */
  inside?: string;
  /** Clay gave no answer about what it calls, so whether it sends or writes at all isn't known. */
  unread?: true;
}

export interface DraftSteps {
  steps: GateStep[];
  /** Every step that stays off after publishing, also one a test proved. None for a function, which runs when something live calls it. */
  off?: StaysOff[];
  /** Nothing known to send or write runs once live. The names are the steps that do run and that Greenware can't judge. */
  idle?: string[];
  /** The play builds a function, so its steps run when something live calls it. */
  function?: true;
  /** Clay didn't show the draft, so the steps are the last ones known. */
  unread?: true;
  /** What Clay gave no answer about, however often it was asked, in words. */
  missing?: string[];
  /** Nothing has read the draft for this gate yet: a gw from before this brought the play here. */
  notRead?: true;
  /** Test runs that hadn't finished, that couldn't be read, or that Clay never named, and that may have run a step for real. */
  unknownRuns: number;
}
export const NO_STEPS: DraftSteps = { steps: [], unknownRuns: 0 };

// ---------------------------------------------------------------------------------------------------------------------
// The play's tests

interface TestRun { rowId: string | null; leaves?: LeavingStep[]; judged?: JudgedStep[] }

/** Every test run this play started, whoever asked for it; `unnamed` holds the calls that never said which runs they started, and `last` what each step was when a test was last asked for. */
function testsOf(f: Factory, play: PlayState): { runs: Map<string, TestRun>; unnamed: { leaves?: LeavingStep[] }[]; last: Map<string, JudgedStep> } {
  const ledger = readLedger(f, play.client, undefined, lostLines(f, play));
  const mine = (c: { play: string | null; mode: string }) => c.play === refString(play) && c.mode === f.config.clay;
  const runs = new Map<string, TestRun>();
  const unnamed: { leaves?: LeavingStep[] }[] = [];
  const last = new Map<string, JudgedStep>();
  for (const c of ledger.calls.filter(mine)) {
    for (const x of c.judged ?? []) last.set(x.id, x);
    // Seeding rows spends and starts no run of the draft.
    if (c.started === null && !/^workflows test-data seed /.test(c.args.join(" "))) unnamed.push({ leaves: c.leaves });
    const said = { ...(c.leaves ? { leaves: c.leaves } : {}), ...(c.judged ? { judged: c.judged } : {}) };
    for (const id of c.started ?? []) if (!runs.has(id)) runs.set(id, { rowId: null, ...said });
    for (const r of c.testRuns ?? []) runs.set(r.runId, { ...runs.get(r.runId), rowId: r.rowId, ...said });
  }
  for (const c of ledger.interrupted) if (mine(c) && /^workflows (?:test-data run|runs test|nodes test) /.test(c.args.join(" "))) unnamed.push({ leaves: c.starts?.leaves });
  return { runs, unnamed, last };
}

/** One save inside the function a step calls, as a run on simulated Clay tells it. */
const SaveInside = z.object({ at: z.string(), name: z.string(), via: z.array(z.string()), ran: z.boolean(), why: z.string().optional() });
type SaveInside = z.infer<typeof SaveInside>;

/** What Clay said of one finished run, kept in the play's events: it doesn't change. */
interface SeenRun { workflowId: string; /** Each step it got to, true when the step completed. */ nodes: Record<string, boolean>; names?: Record<string, string>; /** The saves that completed and prove nothing on their record: why. */ unproven?: Record<string, string>; /** The saves inside the function a step calls, ran or not. Real Clay's run doesn't say. */ inside?: Record<string, SaveInside[]> }
const SETTLED: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

/** What a run did, and whether it is over. Undefined when it can't be read. */
function runSeen(read: ReadJson, runId: string, names: boolean): (SeenRun & { over: boolean }) | undefined {
  const run = read(["workflows", "runs", "get", runId, "--nodes"]);
  if (!isRecord(run) || !Array.isArray(run.nodes)) return undefined;
  // A failed step may have sent before it failed, and one that is still going may yet.
  const got = run.nodes.filter(isRecord).filter((n) => text(n.nodeId) && n.status !== "skipped" && n.status !== "pending");
  return {
    workflowId: isRecord(run.workflow) ? text(run.workflow.id) : "", over: SETTLED.has(text(run.status)),
    nodes: Object.fromEntries(got.map((n) => [text(n.nodeId), n.status === "completed"])),
    // Simulated Clay's own word. Real Clay finishes such a step without a word, and shows no more than that it completed.
    ...(got.some((n) => text(n.unprovenSave)) ? { unproven: Object.fromEntries(got.filter((n) => text(n.unprovenSave)).map((n) => [text(n.nodeId), text(n.unprovenSave)])) } : {}),
    ...(got.some((n) => n.savesInside !== undefined) ? { inside: Object.fromEntries(got.flatMap((n) => { const { data } = z.array(SaveInside).safeParse(n.savesInside); return data ? [[text(n.nodeId), data]] : []; })) } : {}),
    // An older gw kept nothing of what its tests could run, so a step that isn't in the draft any more is told by this.
    ...(names ? { names: Object.fromEntries(got.filter((n) => !nodeReach(text(n.nodeType), []).inside).map((n) => [text(n.nodeId), text(n.nodeName) || text(n.nodeId)])) } : {}),
  };
}

const PARTS: Record<string, string> = { "claygents get": "agent" };
/** What is different about a step since it was tested; null when nothing is, `why` undefined when only Clay's answer failed. */
function changedSince(then: Pick<JudgedStep, "step" | "behind">, now: Pick<LiveStep, "step" | "behind">): { why?: string } | null {
  if (then.step !== now.step) return { why: "the step itself has changed since" };
  let hidden: { why?: string } | null = null;
  for (const [read, was] of Object.entries(then.behind ?? {})) {
    const is = now.behind[read];
    if (is === was) continue;
    const words = read.split(" ");
    const what = `the ${PARTS[words.slice(0, 2).join(" ")] ?? "function"} behind it (${words.at(-1)})`;
    if (is === undefined) hidden ??= {};
    else if (is.startsWith("not shown")) hidden = { why: `Clay no longer shows what ${what} does` };
    // What Clay hid then may be what it shows now.
    else if (was.startsWith("not shown")) hidden ??= { why: `Clay didn't show then what ${what} does` };
    else return { why: `${what} has changed since` };
  }
  return hidden;
}

// ---------------------------------------------------------------------------------------------------------------------
// The list

/** How long to wait before each further try of a read Clay gave no answer to: a busy Clay needs a moment. */
const WAITS_MS = [250, 500, 1000, 1500];
/** What all the further tries of one reading may take together, so a review still opens when Clay is down. */
const MORE_MS = 10_000;
/** Reads as a person, each thing once, and again after a moment when Clay gave no answer. */
const readAsPerson = (f: Factory, play: PlayState, failed?: (passing: Passing | null) => void): ReadJson => {
  const client = loadClient(f, play.client);
  const answers = new Map<string, unknown>();
  let spent = 0;
  let trouble: Passing | null = null;
  const ask = (args: string[]): unknown => {
    try {
      const r = clayx(args, { factory: f, client, stage: "human", play, mode: f.config.clay });
      trouble = clayPassing(r);
      return answered(args, answerOf(r));
    } catch (e) {
      trouble = passingOf(e);
      return undefined; // unread: the list then says so itself
    }
  };
  return (args) => {
    const key = args.join(" ");
    if (!answers.has(key)) {
      let answer = ask(args);
      for (const wait of WAITS_MS) {
        if (answer !== undefined || spent + wait > MORE_MS) break;
        const from = Date.now();
        Bun.sleepSync(wait);
        answer = ask(args);
        spent += Math.max(wait, Date.now() - from);
      }
      if (answer === undefined) failed?.(trouble);
      answers.set(key, answer);
    }
    return answers.get(key);
  };
};

/** What one read asks about, for a person. */
function inWords(read: string): string {
  const [a, b, c, d] = read.split(" ");
  if (a === "workflows" && b === "graph") return "the draft itself";
  if (a === "workflows" && b === "triggers") return "which triggers are live";
  if (a === "workflows" && b === "snapshots") return `the published steps of the function ${d}`;
  if (a === "workflows" && b === "get") return `the function ${c}`;
  if (a === "claygents") return `the agent ${c}`;
  if ((a === "tables" && b !== "list") || a === "functions") return `the table function ${read.split(" ").at(-1)}`;
  return `the workspace's ${a === "ad-syncs" ? "ad syncs" : a}`;
}

/** The steps Build recorded that aren't known to stay inside Clay, for when Clay shows no draft. */
const recordedSteps = (f: Factory, play: PlayState): GateStep[] =>
  Object.entries(shownSnapshot(f, play)?.draftNodes ?? {}).filter(([id, n]) => !id.startsWith("(") && n.nodeType !== "trigger").flatMap(([id, n]): GateStep[] => {
    const reach = n.nodeType ? nodeReach(n.nodeType, n.tools) : { inside: false, why: "a step whose type Build didn't record" };
    return reach.inside ? [] : [{ id, name: n.name || id, why: reach.why, live: null }];
  });

/** Where a step sends, by its inputs. Of a web address only the host: the rest can hold a secret. */
function sendsTo(body: Raw): Record<string, string> {
  const out: Record<string, string> = {};
  for (const tool of Array.isArray(body.tools) ? body.tools.filter(isRecord) : []) {
    for (const [key, set] of Object.entries(isRecord(tool.inputMappingConfig) ? tool.inputMappingConfig : {})) {
      const sort = placeSort(key);
      const value = literal(set);
      if (sort && isRecord(set) && set.type === "reference") out[key] = ELSEWHERE;
      if (!sort || (typeof value !== "string" && typeof value !== "number") || !String(value).trim()) continue;
      const whole = oneLineOf(String(value));
      const host = sort === "address" ? /^(?:https?:\/\/)?([^\s/?#@]+)(?:[/?#]|$)/i.exec(whole)?.[1]?.toLowerCase() : whole;
      out[key] = (host ?? "an address Greenware can't read").slice(0, 200);
    }
  }
  return out;
}

const REFERS = /\{\{\s*([^{}]+?)\s*\}\}/g;
const refers = (v: unknown): string[] => [...new Set([...JSON.stringify(v ?? "").matchAll(REFERS)].map((m) => oneLineOf(m[1]!).slice(0, 80)))];
/** What a step sends or saves, one input each and where it comes from, as the draft says it: nothing compares it with the plan. A text or an address is only said to be there, because it can hold a secret. */
function holdsOf(body: Raw): string[] {
  const out: string[] = [];
  for (const tool of Array.isArray(body.tools) ? body.tools.filter(isRecord) : []) {
    for (const [key, set] of Object.entries(isRecord(tool.inputMappingConfig) ? tool.inputMappingConfig : {})) {
      const [group, field = key] = key.split("|", 2) as [string, string?];
      if (/^selected/.test(field)) continue;
      const name = field === key ? keyWords(key) : `${/lookup/i.test(group) ? "found by " : ""}"${oneLineOf(field)}"`;
      const value = literal(set);
      const from = refers(set);
      const short = typeof value === "number" || typeof value === "boolean" || (typeof value === "string" && value.length <= 60 && !/:\/\/|\n/.test(value) && !secretsIn(`${key}: ${value}`).length) ? oneLineOf(String(value)) : null;
      out.push(`${name} ${from.length ? `from ${from.join(", ")}` : short !== null ? `"${short}"` : value === undefined ? "from another step or the record" : "with a fixed value"}`);
    }
  }
  if (body.message !== undefined) out.push(`the message names ${refers(body.message).join(", ") || "no field"}`);
  // Clay names a rep task's inputs itself, and the step pins them: the settings name none.
  if (isRecord(body.repTask)) {
    const to = isRecord(body.repTask.assignee) ? body.repTask.assignee : {};
    if (to.type !== "input" && (typeof to.userId === "string" || typeof to.userId === "number")) out.push(`the rep task goes to the Clay user ${oneLineOf(String(to.userId))}`);
    for (const [name, x] of Object.entries(inputs(body))) if (isRecord(x) && typeof x.sourcePath === "string") out.push(`the rep task takes ${keyWords(name)} from ${oneLineOf(x.sourcePath)}`);
    const named = refers(body.repTask);
    if (named.length) out.push(`the rep task names ${named.join(", ")}`);
  }
  return out.map((x) => x.slice(0, 200)).slice(0, 60);
}

/** Every step of the draft as it is now, with what each was judged to do: what Gate B compares with the plan. One that isn't in `live` was judged and does nothing. */
export function builtNow(graph: { nodes: Raw[] }, live: readonly LiveStep[]): BuiltSteps {
  const judged = new Map(live.map((x) => [x.id, x]));
  return {
    steps: graph.nodes.filter((n) => n.nodeType !== "trigger" && (text(n.id) || text(n.nodeId))).map((n): BuiltStep => {
      const id = text(n.id) || text(n.nodeId);
      const name = text(n.name) || id;
      const { nodeType = null, tools = [] } = nodeFacts(n);
      const x = judged.get(id);
      const inside = x?.quiet ? x.within ?? [] : [];
      return {
        id, key: stepKey(name), name, type: nodeType, tools, to: sendsTo(n), numbers: readings(n), ...(x ? { holds: holdsOf(n) } : {}),
        ...(!x ? { does: "nothing" as const }
          : inside.length ? { does: inside.some((w) => w.writes) ? "outside" as const : "unknown" as const, why: `calls a function with ${inside.length === 1 ? "a step" : "steps"} that may send or write: ${inside.map((w) => `"${oneLineOf(w.name).slice(0, 100)}"`).join(", ")}` }
          : { does: x.audiences ? "saves" as const : x.writes ? "outside" as const : "unknown" as const, why: oneLineOf(x.why) }),
      };
    }),
    // A connection with no rule that isn't marked as the default says nothing of its route.
    wires: draftRoutes(graph)?.map((r) => { const rule = ruleNames(graph, r); return { from: r.from, to: r.to, other: r.isDefault ? true : rule.length ? false : null, ...(rule.length ? { rule } : {}) }; }) ?? null,
  };
}

/**
 * The draft's steps to compare with the plan: as Clay last showed them, else as Build recorded them. There, only what a
 * reading of Clay judged counts as judged. Null when neither is there.
 */
export function builtSteps(f: Factory, play: PlayState): BuiltSteps | null {
  const last = kept(f, play);
  if (last?.built && !last.list.unread) return last.built;
  const recorded = shownSnapshot(f, play)?.draftNodes;
  if (!recorded) return null;
  const nodes = Object.entries(recorded).filter(([id, n]) => !id.startsWith("(") && n.nodeType !== "trigger");
  const read = !!last && !last.list.unread;
  const listed = new Map((last?.list.steps ?? recordedSteps(f, play)).filter((s) => s.why && !s.gone).map((s) => [s.id, s]));
  return {
    steps: nodes.map(([id, n]): BuiltStep => {
      const s = listed.get(id);
      return {
        id, key: stepKey(n.name || id), name: n.name || id, type: n.nodeType ?? null, tools: n.tools ?? [], to: {},
        ...(s ? { does: s.audiences ? "saves" as const : s.writes ? "outside" as const : "unknown" as const, why: s.why! }
          // A reading that judged every step lists each one that isn't harmless.
          : !read ? { does: "unknown" as const }
          : { does: n.tools?.some((t) => /^clay_action:.*audiences-(?:record|activity)/.test(t)) ? "saves" as const : "nothing" as const }),
      };
    }),
    wires: nodes.every(([, n]) => n.from) ? nodes.flatMap(([id, n]) => n.from!.map((from) => ({ from, to: id, other: null }))) : null,
  };
}

/** What decides about one step, as one reading found it: the fingerprint is made of these, and a refusal says which differ. */
const Part = z.object({
  id: z.string(), name: z.string(), why: z.string(), live: z.boolean().nullable(), off: z.string().optional(),
  writes: z.literal(true).optional(), audiences: z.literal(true).optional(), starts: z.string().optional(),
  /** Which live things those are, by id: another one with the same name is another one. */
  among: z.array(z.string()).optional(),
  /** Its settings, and what Clay showed behind it, as hashes: every address and method in full, and no secret. */
  step: z.string(), behind: z.record(z.string(), z.string()), unread: z.array(z.string()),
});
type Part = z.infer<typeof Part>;
/** One reading of the draft: the list to show, and what decides. */
export interface Reading { list: DraftSteps; /** None when Clay didn't show the draft. */ built?: BuiltSteps; parts: Part[]; unread: string[]; fingerprint: string; runs: Record<string, SeenRun> }

/** The same whenever nothing that matters has changed: no order, no time, no count of tests. */
const fingerprintOf = (parts: readonly Part[], unread: readonly string[]): string =>
  sha256([canonical({ steps: [...parts].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)), unread: [...new Set(unread)].sort() })]);

/** The steps that stay off once live, and whether that is everything known to send or write. */
function offIn(now: readonly LiveStep[]): Pick<DraftSteps, "off" | "idle"> {
  const line = (name: string) => oneLineOf(name).slice(0, 100);
  const as = (x: { id: string; name: string }, off: Off) => ({ id: x.id, name: line(x.name), why: oneLineOf(off.why), ...(off.how ? { how: oneLineOf(off.how) } : {}) });
  const known = now.filter((x) => x.writes || x.within?.some((w) => w.writes));
  return {
    off: now.flatMap((x): StaysOff[] => [
      // How to turn on what the run mode holds is in the refusal: here it would read as something to approve.
      ...(x.off ? [{ ...as(x, x.writes && x.never ? { why: x.off.why } : x.off), ...(x.writes && x.never ? { never: x.never } : {}), ...(!x.writes && x.unread.length ? { unread: true as const } : {}) }] : []),
      ...(x.within ?? []).map((w) => ({ ...as(w, w.off), inside: line(x.name) })),
    ]),
    ...(known.length && known.every((x) => x.off || x.quiet) ? { idle: now.filter((x) => !x.off && !x.quiet).map((x) => line(x.name)) } : {}),
  };
}

const planOf = (f: Factory, play: PlayRef): string => {
  const plan = join(playDir(f, play), "plan.md");
  return existsSync(plan) ? readFileSync(plan, "utf8") : "";
};

/** Read the draft and its tests now. `before` is the list this one follows, `arrival` what the play reached Gate B with, `seen` the runs already read. */
function readSteps(f: Factory, play: PlayState, workflowId: string, before: DraftSteps | null, arrival: readonly Part[] | null, seen: Record<string, SeenRun>): Omit<Reading, "fingerprint"> {
  const read = readAsPerson(f, play);
  const draft = ["workflows", "graph", "get", workflowId, "--mode", "full"];
  const graph = read(draft);
  const golive = goLiveEdits(f, play);
  const all = liveSteps(graph, draftFacts(f, play, read), typeof golive === "string" ? null : golive);
  const untested = typeof golive === "string" ? null : onlyLive(graph, golive);
  // One that does nothing itself is no news for the list of steps no test proves: only what is off in there is told.
  const now = all?.filter((x) => !x.quiet);
  if (!all || !now) return { list: { ...(before ?? { steps: recordedSteps(f, play), unknownRuns: 0 }), idle: undefined, unread: true, missing: [inWords(draft.join(" "))] }, parts: [], unread: [draft.join(" ")], runs: {} };
  const inDraft = new Set((graph as { nodes: Raw[] }).nodes.map((n) => text(n.id) || text(n.nodeId)));

  const { runs, unnamed, last } = testsOf(f, play);
  const listed = new Map(now.map((x) => [x.id, x]));
  const fresh: Record<string, SeenRun> = {};
  const past = new Map<string, { name: string; why: string; sends?: true }>();
  const maybe = new Map<string, LeavingStep>();
  const count = () => new Map<string, { rows: Set<string>; alone: number }>();
  const [ran, tested] = [count(), count()];
  const add = (to: ReturnType<typeof count>, id: string, rowId: string | null) => {
    const c = to.get(id) ?? { rows: new Set<string>(), alone: 0 };
    if (rowId === null) c.alone++;
    else c.rows.add(rowId);
    to.set(id, c);
  };
  /** Of each step a test ran inside Clay: whether one ran it as it is now, else what has changed since the last. */
  const compared = new Map<string, { same?: true; why?: string; unrecorded?: true }>();
  /** The saves that completed in a test and prove nothing, and why. One that another test proved is not told. */
  const unprovenSave = new Map<string, string>();
  /** Of each step that calls a function: the saves in there, by where they are, as the tests that ran the step as it is now left them. */
  const inside = new Map<string, Map<string, SaveInside>>();
  // What was known to send when it ran is told as that, whatever it is now. So is what couldn't be judged then, of a step known to send now.
  const isPast = (x: LeavingStep) => !listed.has(x.id) || !!x.sends;
  const unseen = (leaves: readonly LeavingStep[] | undefined, reached?: Readonly<Record<string, boolean>>) => {
    for (const x of leaves ?? []) if (isPast(x) && !(reached && x.id in reached)) maybe.set(x.id, x);
  };
  const mayLeave = (leaves: readonly LeavingStep[] | undefined) => (leaves ? leaves.length > 0 : listed.size > 0);
  let unknownRuns = 0;
  for (const c of unnamed) if (mayLeave(c.leaves)) unknownRuns++, unseen(c.leaves);
  for (const [runId, { rowId, leaves, judged }] of runs) {
    if (leaves && !leaves.length && !listed.size) continue; // nothing to add to
    const got = Object.hasOwn(seen, runId) ? { ...seen[runId]!, over: true } : runSeen(read, runId, !leaves);
    if (!got) {
      if (mayLeave(leaves)) unknownRuns++, unseen(leaves);
      continue;
    }
    if (got.over && !Object.hasOwn(seen, runId)) fresh[runId] = { workflowId: got.workflowId, nodes: got.nodes, ...(got.names ? { names: got.names } : {}), ...(got.unproven ? { unproven: got.unproven } : {}), ...(got.inside ? { inside: got.inside } : {}) };
    // A test of an earlier draft counts for what was recorded of it then.
    if (got.workflowId && got.workflowId !== workflowId && !leaves) continue;
    const could = leaves ? leaves.map((x) => x.id) : [...listed.keys()];
    if (!got.over && could.some((id) => !(id in got.nodes))) unknownRuns++, unseen(leaves, got.nodes);
    for (const x of leaves ?? []) if (x.id in got.nodes && (isPast(x) || listed.get(x.id)?.writes) && !past.get(x.id)?.sends) past.set(x.id, { name: x.name, why: x.why, ...(x.sends ? { sends: true } : {}) });
    for (const [id, name] of Object.entries(leaves ? {} : got.names ?? {})) if (!inDraft.has(id) && !past.has(id)) past.set(id, { name, why: "" });
    for (const [id, completed] of Object.entries(got.nodes)) {
      const step = listed.get(id);
      if (!step && !past.has(id)) continue;
      if (!leaves || leaves.some((x) => x.id === id)) {
        add(ran, id, rowId);
        continue;
      }
      add(tested, id, rowId);
      const then = judged?.find((x) => x.id === id);
      const differs = then && step ? changedSince(then, step) : null;
      // With each save inside known, those are judged one by one, over all the tests.
      const saves = got.inside?.[id];
      const why = saves ? undefined : got.unproven?.[id];
      if (why) unprovenSave.set(id, why);
      if (saves && then && !differs && completed) {
        const known = inside.get(id) ?? inside.set(id, new Map()).get(id)!;
        // One test that proves a save is enough. Else one that ran it says more than one that didn't.
        const worth = (s: SaveInside | undefined) => (!s ? 0 : !s.ran ? 1 : s.why !== undefined ? 2 : 3);
        for (const s of saves) if (worth(s) > worth(known.get(s.at))) known.set(s.at, s);
      }
      if (then && !differs && completed && !why) compared.set(id, { same: true });
      else if (!compared.get(id)?.same) compared.set(id, then ? { ...differs } : { unrecorded: true });
    }
  }

  const counted = (from: ReturnType<typeof count>, id: string): Ran | undefined => {
    const c = from.get(id);
    return c && { rows: c.rows.size, alone: c.alone };
  };
  const history = (id: string): Partial<GateStep> => {
    const [did, held, p] = [counted(ran, id), counted(tested, id), past.get(id) ?? maybe.get(id)];
    return { ...(did ? { ran: did } : {}), ...(held ? { tested: held } : {}), ...(p ? { past: { why: oneLineOf(p.why), ...(p.sends ? { sends: true as const } : {}) } } : {}), ...(!past.has(id) && maybe.has(id) ? { maybe: true as const } : {}) };
  };
  const line = (name: string) => oneLineOf(name).slice(0, 100);
  // Something live may have begun to watch Audiences since a test saved there.
  const starts = now.some((x) => x.audiences) ? audiencesStart(read, workflowId, true) : null;
  const steps = now.flatMap((x): GateStep[] => {
    const since = compared.get(x.id);
    const then = last.get(x.id);
    const untestedInside = x.savesInside && since?.same ? missingInside(x, inside.get(x.id)) : undefined;
    // The one thing a test settles: a write that stays in Clay, and that ran as it is now.
    if (x.audiences && since?.same && !starts && !untestedInside) return [];
    const began = x.writes && !x.audiences && then && then.was !== "leaves";
    const met = arrival?.find((p) => p.id === x.id);
    const [last_, here] = [then ? changedSince(then, x)?.why : undefined, met ? changedSince(met, x)?.why : undefined];
    const moved = since?.why ? undefined : last_ ? sinceWhen(last_, "it was last checked for a test") : here ? sinceWhen(here, "the play reached Gate B") : undefined;
    return [{
      id: x.id, name: line(x.name), why: oneLineOf(x.audiences && starts ? `${x.why}, and ${starts.why}` : x.why), live: x.live, ...(x.writes ? { writes: true } : {}), ...(x.audiences ? { audiences: true } : {}), ...(x.audiences && starts && !starts.failed ? { starts: true } : {}), ...(x.off ? { off: true } : {}), ...(x.testBody ? { testBody: oneLineOf(x.testBody) } : {}),
      ...history(x.id), ...(since?.why ? { changed: since.why } : {}), ...(moved ? { moved } : {}), ...(since?.unrecorded ? { unrecorded: true } : {}), ...(!since?.same && unprovenSave.has(x.id) ? { unprovenSave: oneLineOf(unprovenSave.get(x.id)!) } : {}), ...(untestedInside ? { untestedInside } : {}), ...(began ? { began: true } : {}),
    }];
  });
  // What ran and is no longer there, or sent then and writes nothing now: what it sent is still sent. One that only an older gw couldn't judge, and that reads as harmless now, is no news.
  for (const [id, x] of [...past, ...maybe]) {
    if (!listed.has(id) && (x.sends || !inDraft.has(id)) && !steps.some((s) => s.id === id)) steps.push({ id, name: line(x.name), ...history(id), ...(inDraft.has(id) ? {} : { gone: true }) });
  }
  // First what became a sender behind the tests' back, then what is known to act outside Clay or did, what only writes to Audiences, and what Greenware can't judge.
  const rank = (s: GateStep) => (s.began ? 0 : (s.writes && !s.audiences) || s.past?.sends ? 1 : s.audiences ? 2 : 3);
  const held = (x: LiveStep) => [...(x.off ? [x.off.why] : []), ...(x.within ?? []).map((w) => `"${oneLineOf(w.name)}": ${w.off.why}`)].join("; ");
  const parts = all.map((x): Part => ({
    id: x.id, name: x.name, why: x.why, live: x.live, step: x.step, behind: x.behind, unread: x.unread, ...(held(x) ? { off: held(x) } : {}), ...(x.writes ? { writes: true } : {}), ...(x.audiences ? { audiences: true } : {}),
    // How many tables a workspace has says nothing new about this play.
    ...(x.audiences && starts ? { starts: starts.why.replace(/ has \d+,/, " has too many,"), ...(starts.ids.length ? { among: starts.ids } : {}) } : {}),
  }));
  const unread = [...new Set([...all.flatMap((x) => x.unread), ...(starts?.unread ?? [])])];
  return { list: { steps: steps.sort((a, b) => rank(a) - rank(b)), unknownRuns, ...(buildsFunction(play.deliverable) ? {} : offIn(all)), ...(unread.length ? { missing: [...new Set(unread.map(inWords))] } : {}) }, built: { ...builtNow(graph as { nodes: Raw[] }, all), ...(untested ? { onlyLive: untested.map((x) => oneLineOf(x.name)) } : {}) }, parts, unread, runs: fresh };
}
/** Which saves inside what a step calls no test proved, or undefined when each was. Without `known`, no run said which steps in there ran. */
function missingInside(x: LiveStep, known: ReadonlyMap<string, SaveInside> | undefined): string | undefined {
  if (!known) return "Clay's runs don't show what ran inside what it calls, so Greenware can't tell whether the saves in there were tested";
  // A save that stays off once live is told as that, and no test needs to run it.
  const off = new Set(x.within?.map((w) => w.id));
  const missing = [...known.values()].filter((s) => (!s.ran || s.why !== undefined) && !off.has(`${x.id}/${s.at}`));
  if (!missing.length) return undefined;
  return `It completed there, but ${missing.map((s) => s.why ?? `inside the function: ${s.via.map((v) => `${v}: inside the function: `).join("")}"${s.name}" ran in no test`).map(oneLineOf).join("; ")}`;
}
/** "the function behind it (t_1) has changed since" as a sentence that says since when. */
const sinceWhen = (why: string, when: string) => `${why[0]!.toUpperCase()}${why.slice(1)}${why.endsWith(" since") ? ` ${when}` : ""}`;

// ---------------------------------------------------------------------------------------------------------------------
// Reviews: what each person was shown

const KEEP = 8;
const REVIEW_FILE = join(".greenware", "gate-review.json");
const Review = z.object({
  at: z.string(),
  /** The hash that review showed. None for the reading made when the play reached the gate. */
  hash: z.string().optional(),
  fingerprint: z.string(), parts: z.array(Part), unread: z.array(z.string()),
});
type Review = z.infer<typeof Review>;
/** The play's last reading and the reviews made of it, newest first. Signed: no stage can say that a person saw something. */
export const GateReview = z.object({ play: z.string(), mode: z.string(), draft: z.string(), list: z.looseObject({ steps: z.array(z.unknown()), unknownRuns: z.number() }), built: z.looseObject({ steps: z.array(z.unknown()) }).optional(), runs: z.record(z.string(), z.unknown()), arrival: Review.optional(), reviews: z.array(Review), mac: z.string().optional() });
interface Kept { list: DraftSteps; built?: BuiltSteps; runs: Record<string, SeenRun>; arrival?: Review; reviews: Review[] }

const listsSteps = (play: PlayState): boolean => play.deliverable === "workflow" || buildsFunction(play.deliverable);
/** Null too for a snapshot.json that isn't the play's own: every view names that itself, and no approval gets past it (gates.ts). */
const draftOf = (f: Factory, play: PlayState) => (listsSteps(play) ? shownSnapshot(f, play) : null);

/** What was kept for the draft Build left. Anything unreadable, unsigned or of another draft is nothing. */
function kept(f: Factory, play: PlayState): Kept | null {
  const path = join(playDir(f, play), REVIEW_FILE);
  try {
    if (!existsSync(path)) return null;
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const { data } = GateReview.safeParse(raw);
    return data && verifyRecord(f.root, raw) && data.play === refString(play) && data.mode === f.config.clay && data.draft === draftOf(f, play)?.snapshotId ? (data as unknown as Kept) : null;
  } catch {
    return null;
  }
}

function keep(f: Factory, play: PlayState, r: Reading, change: Pick<Partial<Kept>, "arrival" | "reviews">): void {
  const before = kept(f, play);
  const draft = draftOf(f, play)!.snapshotId;
  writeSignedRecord(f, join(playDir(f, play), REVIEW_FILE), "gate review", { play: refString(play), mode: f.config.clay, draft, list: { ...r.list }, ...(r.built ? { built: { ...r.built } } : {}), runs: { ...before?.runs, ...r.runs }, ...(before?.arrival ? { arrival: before.arrival } : {}), reviews: before?.reviews ?? [], ...change });
}

/** Reads the finished draft in Clay now. Null when the play has none. */
function readNow(f: Factory, play: PlayState): Reading | null {
  const snap = draftOf(f, play);
  if (!snap?.workflowId) return null;
  const before = kept(f, play);
  const r = readSteps(f, play, snap.workflowId, before?.list ?? null, before?.arrival?.parts ?? null, before?.runs ?? {});
  return { ...r, list: { ...r.list, ...(buildsFunction(play.deliverable) ? { function: true } : {}) }, fingerprint: fingerprintOf(r.parts, r.unread) };
}
const reviewOf = (r: Reading, hash?: string): Review => ({ at: nowIso(), ...(hash ? { hash } : {}), fingerprint: r.fingerprint, parts: r.parts, unread: r.unread });

/** Reads the finished draft when the play reaches Gate B, for every pane that shows it until a person opens a review. */
export function noteDraftSteps(f: Factory, play: PlayState): DraftSteps {
  const r = readNow(f, play);
  if (!r) return NO_STEPS;
  keep(f, play, r, { arrival: reviewOf(r), reviews: [] });
  return r.list;
}

/** The list as it was last read, for a pane that only shows it. It never reads Clay. */
export const draftSteps = (f: Factory, play: PlayState): DraftSteps => kept(f, play)?.list ?? (play.stage === "gate_b" && play.status === "gate" && draftOf(f, play)?.workflowId ? { ...NO_STEPS, notRead: true } : NO_STEPS);

/** Why a draft isn't published, and what the new plan is told. */
export interface NeverOn { why: string; replan: string }
/** True of every such draft: golive.md may set no run mode, set it in another step than the check reads, or the check may ask for another word. */
export const RUN_MODE_REPLAN = "set the run mode to live at go-live in the step the live-run checks read it from, and have each of them ask for live";

/**
 * Why publishing this draft makes no sense whatever the person wants: the run mode keeps a step that sends or writes off
 * before and after golive.md's edits. Build refuses that too (neverLiveErrors); this is a draft an older gw built. Read
 * from the last reading, never from Clay. Anything else that keeps a step off may be meant: staysOffLines shows it.
 */
export function neverTurnsOn(f: Factory, play: PlayState): NeverOn | null {
  return play.deliverable === "workflow" ? neverOn(wrongRunMode(f, play), draftSteps(f, play).off ?? []) : null;
}
/** golive.md's lines that set a run mode to something other than "live", or null. */
function wrongRunMode(f: Factory, play: PlayState): string | null {
  const edits = goLiveEdits(f, play);
  if (typeof edits === "string" || !edits.length) return null;
  return runModeErrors(edits, planOf(f, play), true).filter((e) => e.startsWith("golive.md")).join("; ") || null;
}
/** How many reasons are told in full. */
const REASONS = 3;
const quoted = (steps: readonly { name: string }[]) => steps.map((s) => `"${oneLineOf(s.name)}"`).join(", ");
function neverOn(wrong: string | null, off: readonly StaysOff[]): NeverOn | null {
  const shut = off.filter((s) => s.never);
  if (!shut.length) return null;
  if (wrong) return { why: `${wrong}. That is ${quoted(shut)}`, replan: RUN_MODE_REPLAN };
  const reasons = [...new Set(shut.map((s) => s.never!))];
  return {
    why: reasons.slice(0, REASONS).map((why) => {
      const held = shut.filter((s) => s.never === why);
      return `${quoted(held)} ${held.length === 1 ? "writes or sends" : "write or send"}, and would stay off after go-live: ${why}, and golive.md doesn't change that`;
    }).join(". ") + (reasons.length > REASONS ? `. So would ${quoted(shut.filter((s) => reasons.indexOf(s.never!) >= REASONS))}` : ""),
    replan: RUN_MODE_REPLAN,
  };
}

/**
 * The lines on what stays off, for Gate B before a person approves, and with `live` for gw show and ops.md once it is
 * published. The one place that words them; every line is a warning.
 */
export function staysOffLines(d: Pick<DraftSteps, "off" | "idle">, live = false): { text: string; tone: "warn" }[] {
  if (!d.off?.length) return [];
  const after = live ? "now" : "after publishing";
  return [
    ...(!d.idle ? [] : [d.idle.length
      ? `Nothing known to send or write runs ${after}. Greenware can't tell what ${quoted(d.idle.map((name) => ({ name })))} ${d.idle.length === 1 ? "does, and that step runs" : "do, and those steps run"}.`
      : live ? "This workflow is live, and it sends and writes nothing now." : "Nothing will be sent or written after publishing."]),
    ...d.off.map((s) => `${nameIn(d.off!, s)}${s.inside ? `, in the function "${s.inside}" calls,` : ""} stays off${live ? "" : " after publishing"}: ${s.why}.${s.how ? ` ${s.how}.` : ""}`),
  ].map((text) => ({ text, tone: "warn" as const }));
}

/** What Publish finds in the draft before it changes or sends anything. */
export type AtPublish =
  | { shut: NeverOn }
  /** Clay didn't show enough to tell, and nobody may take that for a yes. `passing`: it will when it answers again. */
  | { unread: string; passing: Passing | null; wrong: boolean }
  | {
    /** What stays off, by step. */
    off: StaysOff[]; idle?: string[];
    /** The steps that run, by id, when all of what they do could be read. */
    runs: string[];
    /** What couldn't be told: whether a step runs, or what something behind one does. It stops nothing. */
    unsure: string[];
  };
/** The same before Publish does anything. An older gw kept no reading of the draft, and golive.md or the draft may be at fault, so Clay is read now. */
export function neverOnAtPublish(f: Factory, play: PlayState): AtPublish {
  const workflow = play.deliverable === "workflow" ? draftOf(f, play)?.workflowId : undefined;
  if (!workflow) return { off: [], runs: [], unsure: [] };
  const wrong = wrongRunMode(f, play);
  let passing: Passing | null = null;
  const read = readAsPerson(f, play, (p) => void (passing ??= p));
  const edits = goLiveEdits(f, play);
  const steps = liveSteps(read(["workflows", "graph", "get", workflow, "--mode", "full"]), draftFacts(f, play, read), typeof edits === "string" ? null : edits);
  const found = steps && offIn(steps);
  const shut = found && neverOn(wrong, found.off!);
  if (shut) return { shut };
  // A function or an agent that Clay doesn't show leaves a step unjudged, and the rest of the draft still says what runs.
  if (!steps || ((passing || wrong) && steps.some((s) => s.writes && s.live === null))) {
    return { unread: `${wrong ? `${wrong}. ` : ""}Clay didn't show ${steps ? "all of the draft" : "the draft"}, so gw can't tell which steps ${wrong ? "those are" : "would stay off"}`, passing, wrong: !!wrong };
  }
  const line = (name: string) => oneLineOf(name).slice(0, 100);
  const missing = [...new Set(steps.flatMap((s) => s.unread).map(inWords))];
  return {
    off: found!.off!, ...(found!.idle ? { idle: found!.idle } : {}), runs: steps.filter((s) => s.live && !s.unread.length).map((s) => s.id),
    unsure: [
      ...steps.filter((s) => s.live === null).map((s) => `"${line(s.name)}": ${oneLineOf(s.why)}. Greenware couldn't read whether it runs once live.`),
      ...(missing.length ? [`Clay gave no answer about ${missing.join(", ")} when this was published, also when asked again, so Greenware can't tell what ${quoted(steps.filter((s) => s.unread.length))} would do.`] : []),
    ],
  };
}

/**
 * How the steps that stay off differ from the ones the person saw when they approved Gate B, or null when they don't.
 * `approved` is undefined in an approval made before Gate B showed them: then any step that stays off is news.
 */
export function offUnseen(found: Extract<AtPublish, { off: unknown }>, approved: readonly { id: string; name: string }[] | undefined): string | null {
  const news = found.off.filter((s) => !s.unread && !approved?.some((x) => x.id === s.id));
  // A step in a function goes by its caller's id and its own.
  const runs = (approved ?? []).filter((x) => found.runs.includes(x.id.split("/")[0]!) && !found.off.some((s) => s.id === x.id));
  return [
    ...(news.length ? staysOffLines({ off: news }).map((l) => l.text) : []),
    ...runs.map((x) => `"${oneLineOf(x.name)}" was to stay off when you approved, and would now run after publishing.`),
  ].join(" ") || null;
}

const HAVE_IT_PLANNED = "Have it planned again: ";
const reopenWith = (ref: PlayRef, replan: string) => `gw reopen ${refString(ref)} --gate A --comment "${replan}"`;
/** How a play past Gate B gets there, and how Publish's refusal ends when nothing else helps. */
export const neverOnReopen = (ref: PlayRef): string => `${HAVE_IT_PLANNED}${reopenWith(ref, RUN_MODE_REPLAN)}`;
/** The command Publish's refusal ended with, or null: a retry would only be refused again. */
export const neverOnCommand = (play: PlayState): string | null => (play.statusMessage?.endsWith(`. ${neverOnReopen(play)}`) ? reopenWith(play, RUN_MODE_REPLAN) : null);

/**
 * What a published play says of the steps that don't run, for gw show and ops.md. A draft the run mode keeps from
 * sending isn't published, so `shut` means that it already was: by an older gw, or by a publish that was only recorded now.
 */
export function liveNotes(f: Factory, play: PlayState, found: AtPublish): PlayState["liveNotes"] {
  if ("shut" in found) {
    const anew = changeCommand(f, { ...play, status: "done" }, found.shut.replan).replace(/^.*?: /, "");
    return { wrong: true, lines: [`This workflow is live, but not all of it runs. ${found.shut.why}. In Clay, set what holds it off to its live value and publish there. From then on it acts on real people, so try it on a few records first. Or start a new play: ${anew}`] };
  }
  if ("unread" in found) return { lines: [], unsure: [`This workflow is live, and gw couldn't check that every step that writes or sends runs. ${found.unread}. Look in Clay at what holds each one off`] };
  const lines = staysOffLines(found, true).map((l) => l.text);
  return lines.length || found.unsure.length ? { lines, ...(found.unsure.length ? { unsure: found.unsure } : {}) } : undefined;
}

/** The review an approval covers: its hash, and when it was shown. */
export interface Covered { hash?: string; at?: string }

/** The hash of a review: what Gate B binds in files, and what Clay showed of the steps. */
const reviewHash = (files: string, r: Reading) => sha256([files, "draft steps", r.fingerprint]);

/** A person opens a review of Gate B: Clay is read now, and the hash covers exactly the list to show with it. `printed` keeps it as shown. Null when the play has no steps to list, and then `files` is the hash. */
export function openSteps(f: Factory, play: PlayState, files: string): { hash: string; list: DraftSteps; printed: () => void } | null {
  const r = readNow(f, play);
  if (!r) return null;
  const hash = reviewHash(files, r);
  return { hash, list: r.list, printed: reading(f, play, r, hash) };
}
/** The hash of the review of Gate B a person opened last, or undefined when nobody opened one of this draft. */
export const lastReviewHash = (f: Factory, play: PlayState): string | undefined => kept(f, play)?.reviews[0]?.hash;
/** Keeps this reading for every pane, as nothing a person has seen yet. What it returns keeps it as a review they were shown: that reading as it was, and only while it is still of the play's draft. */
function reading(f: Factory, play: PlayState, r: Reading, hash: string): () => void {
  const draft = draftOf(f, play)?.snapshotId;
  const review = reviewOf(r, hash);
  keep(f, play, r, {});
  return () => {
    if (draftOf(f, play)?.snapshotId !== draft) return;
    const now = kept(f, play);
    keep(f, play, { ...r, list: now?.list ?? r.list }, { reviews: [review, ...(now?.reviews ?? []).filter((x) => x.hash !== hash)].slice(0, KEEP) });
  };
}

/** What is different about the steps between two readings, one line for each. */
function differences(then: Review, now: Reading): string[] {
  const was = new Map(then.parts.map((p) => [p.id, p]));
  const out = now.parts.flatMap((p): string[] => {
    const old = was.get(p.id);
    was.delete(p.id);
    const line = now.list.steps.find((s) => s.id === p.id);
    const does = p.why + (p.starts ? `, and ${p.starts}` : "");
    if (!old) return [`"${oneLineOf(p.name)}" wasn't there: ${line ? saidOf(line, now.list.function) : oneLineOf(does)}`];
    if (canonical(old) === canonical(p)) return [];
    const before = old.why + (old.starts ? `, and ${old.starts}` : "");
    const moved = changedSince(old, p)?.why;
    return [`"${oneLineOf(p.name)}": ${[
      ...(before === does && canonical(old.among ?? []) !== canonical(p.among ?? []) ? ["what is live and starts from Audiences isn't the same as before, though it has the same names"] : []),
      ...(before === does ? [] : [`now ${oneLineOf(does)}. Before: ${oneLineOf(before)}`]),
      ...(moved ? [`${moved}${moved.endsWith(" since") ? " then" : ""}`] : []),
      ...(p.unread.length && canonical(old.unread) !== canonical(p.unread) ? [`Clay gave no answer about ${p.unread.map(inWords).join(", ")}`] : []),
      ...(old.name === p.name ? [] : [`its name was "${oneLineOf(old.name)}"`]),
      ...(old.live === p.live && old.off === p.off ? [] : ["whether it runs once live has changed"]),
    ].join("; ") || "something about it has changed"}`];
  });
  const unread = now.unread.filter((x) => !then.unread.includes(x) && !now.parts.some((p) => p.unread.includes(x)));
  return [
    ...out,
    // A draft that can't be read says nothing of its steps.
    ...(now.list.unread ? [] : [...was.values()].map((p) => `"${oneLineOf(p.name)}" isn't there any more, or sends and writes nothing now`)),
    ...(unread.length ? [`Clay gave no answer about ${[...new Set(unread.map(inWords))].join(", ")}`] : []),
    ...(then.unread.length && !now.unread.length ? ["Clay showed all of it this time"] : []),
  ];
}

/**
 * Whether Gate B can be approved on what Clay shows now. `expected` is the hash of the review the person read, and only
 * that review counts. Without one it is the last review a person opened, and all its hash covers has to be the same, not
 * only the steps. A refusal is itself a new review, once it is
 * `printed`: what changed, the whole list, and the hash that approves it. When it can be approved, `covers` is the review that counted.
 * `changed` is empty when every step is as it was, and something else the hash covers moved.
 * `first`: nobody was ever shown one, so nothing can be approved yet, and `changed` is what is different since the play
 * reached the gate.
 */
export function comparedSteps(f: Factory, play: PlayState, files: string, expected?: string): { covers: Covered } | { first: boolean; /** The steps are as they were: something else in the review changed. */ same: boolean; changed: string[]; list: DraftSteps; hash: string; printed: () => void } | null {
  const now = readNow(f, play);
  if (!now) return null;
  const before = kept(f, play);
  const hash = reviewHash(files, now);
  const saw = expected === undefined ? before?.reviews[0] : before?.reviews.find((x) => x.hash === expected);
  if ((expected ?? saw?.hash) === hash) {
    keep(f, play, now, {});
    return { covers: { ...(saw ? { at: saw.at } : {}), ...(expected !== undefined ? { hash: expected } : saw?.hash ? { hash: saw.hash } : {}) } };
  }
  const printed = reading(f, play, now, hash);
  const basis = saw ?? (expected === undefined ? before?.arrival : undefined);
  const changed = basis ? differences(basis, now) : [];
  const first = expected === undefined && !saw;
  return { first, same: saw?.fingerprint === now.fingerprint, changed: changed.length || first || saw?.fingerprint === now.fingerprint ? changed : [saw ? "something about these steps has changed" : "Greenware has no record of a review with that hash"], list: now.list, hash, printed };
}

const some = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const times = (r: Ran) => [...(r.rows ? [some(r.rows, "test row")] : []), ...(r.alone ? [`${some(r.alone, "test")} without a row`] : [])].join(" and ");

/** All there is to say of one step, after its name. `published`: it is live already. */
function saidOf(s: GateStep, isFunction = false, published = false): string {
  const sent = s.past ? !!s.past.sends : !!s.writes && !s.audiences;
  const fate = !s.why
    ? s.gone ? `It isn't in the draft any more${s.past?.why ? "" : ", and Greenware kept no record of what it did"}` : "As it is now, it sends and writes nothing"
    : isFunction ? "It runs for real people whenever something live calls this function"
    : s.off || s.live === false ? (published ? "It stays off, so nothing starts it until a person turns it on" : "Stays off after publishing")
    : published ? null
    : s.live === null || s.live === undefined ? "Greenware couldn't read whether it runs once live, so count on it acting on real people"
    : s.audiences ? "Once live, it writes to real records in Audiences" : s.writes ? "Once live, it acts on real people" : "Once live, it runs for real people, whatever it does";
  return [
    ...(s.why ? [s.why] : []),
    ...(s.began ? ["It didn't send or write outside Clay when it was last tested, and now it does"] : []),
    ...(s.ran ? [`Already ran in tests, for ${times(s.ran)}: ${sent ? "whatever it sent has already gone out" : "if it sends or changes anything, that has already happened"}`] : s.maybe ? ["May have run in a test Greenware can't see"] : []),
    ...(s.past?.why && s.past.why !== s.why ? [`As it was then, it ${s.past.why}`] : []),
    ...(s.tested && s.why ? [`Tests ran it for ${times(s.tested)}${s.changed ? `, but ${s.changed}` : s.unrecorded ? ", but Greenware kept no record of what it was then" : s.audiences ? "" : ", when the draft or Clay showed that it sent nothing"}`] : []),
    ...(s.unprovenSave ? [`It completed there, but ${s.unprovenSave}`] : []),
    ...(s.untestedInside && s.why ? [s.untestedInside] : []),
    ...(s.moved && s.why ? [s.moved] : []),
    ...(fate ? [fate] : []),
    ...(s.why && s.testBody && !s.off && s.live !== false ? [`Its body says ${s.testBody}, so ${published || isFunction ? "it may send only tests" : "after go-live it may send only tests"}`] : []),
  ].join(". ");
}

/** Two steps with one name are told apart by the id Clay shows for each. */
const nameIn = (steps: readonly { id: string; name: string }[], s: { id: string; name: string }) => `"${s.name}"${steps.filter((x) => x.name === s.name).length > 1 ? ` (${s.id})` : ""}`;

/** One step of the list, with all there is to say of it. */
export const stepLine = (d: DraftSteps, s: GateStep): string => `${nameIn(d.steps, s)}: ${saidOf(s, d.function)}`;

/** Gate B's lines about those steps: each once, those known to send or write first. */
export function draftStepLines(d: DraftSteps): { text: string; warn: boolean; heading?: boolean; step?: GateStep }[] {
  const lines: { text: string; warn: boolean; heading?: boolean; step?: GateStep }[] = [];
  const began = d.steps.filter((s) => s.began);
  if (began.length) lines.push({ text: `Changed since it was tested: ${began.map((s) => nameIn(d.steps, s)).join(", ")} now ${began.length === 1 ? "sends or writes" : "send or write"} outside Clay. Find out in Clay who changed ${began.length === 1 ? "it" : "them"} and why before you approve`, warn: true });
  if (d.notRead) lines.push({ text: "Greenware hasn't read this draft's steps for Gate B yet. Open the review with gw show: it reads them from Clay and lists what sends or writes", warn: true });
  if (d.missing?.length) lines.push({ text: `Greenware got no answer from Clay about ${d.missing.join(", ")}, also when it asked again. If you approve now, you approve without knowing what that does`, warn: true });
  if (d.unread) lines.push({ text: "Greenware couldn't read all of the draft in Clay, so this list may leave out steps, or tests that already ran one. Look at the draft in Clay before you approve", warn: true });
  if (d.steps.length) {
    const n = d.steps.length;
    const live = d.steps.some((s) => s.why);
    lines.push({ text: `Not proven by a test: ${some(n, "step")} that ${n === 1 ? "sends or writes" : "send or write"}, or that Greenware can't judge. Check ${n === 1 ? "it" : "each"} before you approve${live ? "; after publishing, ops.md says how to try them on a few records first" : ""}:`, warn: true, heading: true });
  }
  for (const s of d.steps) lines.push({ text: `  ${stepLine(d, s)}`, warn: true, step: s });
  if (d.unknownRuns) lines.push({ text: `  Greenware can't see all of ${some(d.unknownRuns, "test run")} (not finished, or Clay didn't show it), so ${d.steps.length === 1 ? "this step" : "these steps"} may have run there too`, warn: true });
  return lines;
}

/**
 * ops.md's section on trying those steps by hand, or "" when there are none. A published workflow is read again: what it
 * calls may have changed since Gate B. Publishing a function rewrites its draft, so there Gate B's own list stands.
 * `where` opens the workflow; `runs` lists its runs.
 */
export function firstLiveCheck(f: Factory, ref: PlayRef, where: string, runs: string): string {
  const play = loadPlay(f, ref);
  const list = buildsFunction(play.deliverable) ? draftSteps(f, play) : readNow(f, play)?.list ?? NO_STEPS;
  const steps = list.steps.filter((s) => s.why);
  if (!steps.length) return "";
  const began = steps.filter((s) => s.began);
  return `
## First live check
${began.length ? `\n**Changed since it was tested:** ${began.map((s) => nameIn(steps, s)).join(", ")} now ${began.length === 1 ? "sends or writes" : "send or write"} outside Clay. Look at ${began.length === 1 ? "it" : "them"} in Clay before anything else.\n` : ""}${list.unread ? "\nClay didn't show the workflow when this was written, so these are the steps Gate B listed.\n" : ""}
Greenware's tests don't prove ${steps.length === 1 ? "this step" : `these ${steps.length} steps`}, because a test can't take back a message or a record:

${steps.map((s) => `- ${nameIn(steps, s)}: ${saidOf(s, list.function, true)}`).join("\n")}

A person starts the first real run, on two or three records they choose by name:

1. Pick records where a wrong message or record does no harm, such as your own company or a colleague.
2. If the trigger is live, records can arrive on their own at any time. To have this check come before them, stop it first: \`gw pause ${refString(ref)}\`.
3. Open ${where} and run it on those records only.
4. Look at what arrived, in Clay and outside it, then at the runs: \`${runs}\`. When both are right, and you paused it: \`gw resume ${refString(ref)}\`.
`;
}
