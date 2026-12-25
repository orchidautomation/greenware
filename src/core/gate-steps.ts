import { answerOf, clayx } from "../clay/clayx.ts";
import { audiencesStart, draftFacts, type ReadJson } from "./draft-reach.ts";
import { type Factory, loadClient } from "./factory.ts";
import { goLiveEdits, nodeReach } from "./golive.ts";
import { type JudgedStep, type LeavingStep, readLedger } from "./ledger.ts";
import { type LiveStep, liveSteps } from "./made-guard.ts";
import { oneLineOf } from "./open-settings.ts";
import { buildsFunction } from "./pipeline.ts";
import { appendEvent, loadPlay, type PlayRef, readEvents, refString } from "./play.ts";
import type { PlayState } from "./schemas.ts";
import { snapshotOf } from "./snapshot.ts";

/**
 * The steps a person has to look at before they approve Gate B, and try first after publishing (ORCHID-752): one list,
 * for Gate B and for ops.md's "First live check".
 *
 * It starts from what is true now: every step of the draft that may write or send, with golive.md's edits in, read from
 * Clay when the list is made (liveSteps). The play's tests only add to it: what already ran, and what has changed since.
 * They take one kind of step off it: a write to Clay's own Audiences that a test ran as it is now, while nothing live
 * starts from Audiences. A step that may act outside Clay is never taken off, whatever was tested.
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
  off?: string;
  /** Tests that may have run it for real: nothing was known to hold it off. */
  ran?: Ran;
  /** Tests the guard let run because it stayed inside Clay then. */
  tested?: Ran;
  /** What has changed since those, as the start of a sentence: `the function behind it (t_1) has changed since`. */
  changed?: string;
  /** Those tests were run by a gw that didn't keep what the step was. */
  unrecorded?: true;
  /** It is known to send or write outside Clay now, and wasn't when a test was last checked. */
  began?: true;
  /** What it was when it ran, when that is worth saying: it sent then, or it isn't listed now. */
  past?: { why: string; sends?: true };
  /** It may have run in a test Greenware can't see. */
  maybe?: true;
  gone?: true;
}

export interface DraftSteps {
  steps: GateStep[];
  /** The play builds a function, so its steps run when something live calls it. */
  function?: true;
  /** Clay didn't show the draft, so the steps are the last ones known. */
  unread?: true;
  /** Test runs that hadn't finished, that couldn't be read, or that Clay never named, and that may have run a step for real. */
  unknownRuns: number;
}
export const NO_STEPS: DraftSteps = { steps: [], unknownRuns: 0 };

// ---------------------------------------------------------------------------------------------------------------------
// The play's tests

interface TestRun { rowId: string | null; leaves?: LeavingStep[]; judged?: JudgedStep[] }

/** Every test run this play started, whoever asked for it; `unnamed` holds the calls that never said which runs they started, and `last` what each step was when a test was last asked for. */
function testsOf(f: Factory, play: PlayState): { runs: Map<string, TestRun>; unnamed: { leaves?: LeavingStep[] }[]; last: Map<string, JudgedStep> } {
  const ledger = readLedger(f, play.client);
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

/** What Clay said of one finished run, kept in the play's events: it doesn't change. */
interface SeenRun { workflowId: string; /** Each step it got to, true when the step completed. */ nodes: Record<string, boolean>; names?: Record<string, string> }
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
    // An older gw kept nothing of what its tests could run, so a step that isn't in the draft any more is told by this.
    ...(names ? { names: Object.fromEntries(got.filter((n) => !nodeReach(text(n.nodeType), []).inside).map((n) => [text(n.nodeId), text(n.nodeName) || text(n.nodeId)])) } : {}),
  };
}

const PARTS: Record<string, string> = { "claygents get": "agent" };
/** What is different about a step since it was tested; null when nothing is, `why` undefined when only Clay's answer failed. */
function changedSince(then: JudgedStep, now: Pick<LiveStep, "step" | "behind">): { why?: string } | null {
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

const readAsPerson = (f: Factory, play: PlayState): ReadJson => {
  const client = loadClient(f, play.client);
  return (args) => {
    try {
      return answerOf(clayx(args, { factory: f, client, stage: "human", play, mode: f.config.clay }));
    } catch {
      return undefined; // unread: the list then says so itself
    }
  };
};

/** The steps Build recorded that aren't known to stay inside Clay, for when Clay shows no draft. */
const recordedSteps = (f: Factory, play: PlayState): GateStep[] =>
  Object.entries(snapshotOf(f, play)?.draftNodes ?? {}).filter(([id, n]) => !id.startsWith("(") && n.nodeType !== "trigger").flatMap(([id, n]): GateStep[] => {
    const reach = n.nodeType ? nodeReach(n.nodeType, n.tools) : { inside: false, why: "a step whose type Build didn't record" };
    return reach.inside ? [] : [{ id, name: n.name || id, why: reach.why, live: null }];
  });

/** Read the draft and its tests now. `before` is the list this one follows, `seen` the runs already read. */
function readSteps(f: Factory, play: PlayState, workflowId: string, before: DraftSteps | null, seen: Record<string, SeenRun>): { list: DraftSteps; read: Record<string, SeenRun> } {
  const read = readAsPerson(f, play);
  const graph = read(["workflows", "graph", "get", workflowId, "--mode", "full"]);
  const golive = goLiveEdits(f, play);
  const now = liveSteps(graph, draftFacts(f, play, read), typeof golive === "string" ? null : golive);
  if (!now) return { list: before ? { ...before, unread: true } : { steps: recordedSteps(f, play), unread: true, unknownRuns: 0 }, read: {} };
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
    if (got.over && !Object.hasOwn(seen, runId)) fresh[runId] = { workflowId: got.workflowId, nodes: got.nodes, ...(got.names ? { names: got.names } : {}) };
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
      if (then && !differs && completed) compared.set(id, { same: true });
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
  const starts = now.some((x) => x.audiences) ? audiencesStart(read, workflowId) : null;
  const steps = now.flatMap((x): GateStep[] => {
    const since = compared.get(x.id);
    const then = last.get(x.id);
    // The one thing a test settles: a write that stays in Clay, and that ran as it is now.
    if (x.audiences && since?.same && !starts) return [];
    const began = x.writes && !x.audiences && then && then.was !== "leaves";
    return [{
      id: x.id, name: line(x.name), why: oneLineOf(x.audiences && starts ? `${x.why}, and ${starts.why}` : x.why), live: x.live, ...(x.writes ? { writes: true } : {}), ...(x.audiences ? { audiences: true } : {}), ...(x.audiences && starts && !starts.failed ? { starts: true } : {}), ...(x.off ? { off: oneLineOf(x.off) } : {}),
      ...history(x.id), ...(since?.why ? { changed: since.why } : {}), ...(since?.unrecorded ? { unrecorded: true } : {}), ...(began ? { began: true } : {}),
    }];
  });
  // What ran and is no longer there, or sent then and writes nothing now: what it sent is still sent. One that only an older gw couldn't judge, and that reads as harmless now, is no news.
  for (const [id, x] of [...past, ...maybe]) {
    if (!listed.has(id) && (x.sends || !inDraft.has(id)) && !steps.some((s) => s.id === id)) steps.push({ id, name: line(x.name), ...history(id), ...(inDraft.has(id) ? {} : { gone: true }) });
  }
  // First what became a sender behind the tests' back, then what is known to act outside Clay or did, what only writes to Audiences, and what Greenware can't judge.
  const rank = (s: GateStep) => (s.began ? 0 : (s.writes && !s.audiences) || s.past?.sends ? 1 : s.audiences ? 2 : 3);
  return { list: { steps: steps.sort((a, b) => rank(a) - rank(b)), unknownRuns }, read: fresh };
}

/** What a list was made from: the draft, and the tests that had run on it. */
function listKey(f: Factory, play: PlayState): string | null {
  const snap = play.deliverable === "workflow" || buildsFunction(play.deliverable) ? snapshotOf(f, play) : null;
  if (!snap?.workflowId) return null;
  const { runs, unnamed } = testsOf(f, play);
  return `4:${snap.snapshotId}:${runs.size}:${unnamed.length}`;
}

interface Note { at: string; key: string; list: DraftSteps }
/** The last list made for this play, and every finished run read for one. `older`: only a gw from before this kept one. */
function notesOf(f: Factory, play: PlayState): { last: Note | null; older: boolean; seen: Record<string, SeenRun> } {
  let last: Note | null = null;
  let older = false;
  const seen: Record<string, SeenRun> = {};
  for (const e of readEvents(f, play)) {
    const note = e.type === "note" && isRecord(e.data) && isRecord(e.data.draftSteps) ? e.data.draftSteps : null;
    if (!note) continue;
    if (!Array.isArray(note.steps)) {
      older = true;
      continue;
    }
    if (isRecord(note.runs)) Object.assign(seen, note.runs);
    last = { at: e.ts, key: text(note.key), list: { steps: note.steps as GateStep[], unknownRuns: Number(note.unknownRuns) || 0, ...(note.unread ? { unread: true } : {}), ...(note.function ? { function: true } : {}) } };
  }
  return { last, older, seen };
}

/** Reads the finished draft and keeps what a person has to know of its steps. Called when a play reaches Gate B, and again whenever that has to be true now. */
export function noteDraftSteps(f: Factory, play: PlayState): DraftSteps {
  const key = listKey(f, play);
  if (!key) return NO_STEPS;
  const { last, seen } = notesOf(f, play);
  const sameDraft = last && last.key.split(":")[1] === key.split(":")[1];
  const { list: found, read } = readSteps(f, play, snapshotOf(f, play)!.workflowId, sameDraft ? last.list : null, seen);
  const list: DraftSteps = { ...found, ...(buildsFunction(play.deliverable) ? { function: true } : {}) };
  appendEvent(f, play, "note", { draftSteps: { ...list, key, ...(Object.keys(read).length ? { runs: read } : {}) } });
  return list;
}

/** How long a list stands while a play waits at Gate B. Approving always reads again. */
const REREAD_MS = 5 * 60_000;

/** The list for Gate B: the last one, or a new one when the play waits there and the draft, its tests or five minutes have gone by. */
export function draftSteps(f: Factory, play: PlayState): DraftSteps {
  const { last } = notesOf(f, play);
  if (play.stage !== "gate_b" || play.status !== "gate") return last?.list ?? NO_STEPS;
  const stale = !last || last.key !== listKey(f, play) || Date.now() - Date.parse(last.at) > REREAD_MS;
  return stale ? noteDraftSteps(f, play) : last.list;
}

const acts = (s: GateStep) => !!s.why && (!s.audiences || !!s.starts);
/**
 * Why Gate B can't be approved yet: read now, a step may act outside Clay that the list a person could have seen didn't
 * have, or had as one Greenware couldn't judge. Null when nothing is new. Asking again after looking is all it takes.
 */
export function newAtGateB(f: Factory, play: PlayState): string | null {
  const { last, older } = notesOf(f, play);
  const now = noteDraftSteps(f, play);
  // Nothing was ever listed: a play that no gw brought to the gate.
  if (!last && !older) return null;
  const had = new Map((last?.list.steps ?? []).filter(acts).map((s) => [s.id, s]));
  const fresh = now.steps.filter((s) => acts(s) && (!had.has(s.id) || (s.writes && !had.get(s.id)!.writes)));
  if (!fresh.length) return null;
  return `Gate B: Clay shows something Gate B didn't list before. Look at ${fresh.length === 1 ? "it" : "them"}, then approve again if that is what you want live:\n${fresh.map((s) => `  "${s.name}": ${saidOf(s, now.function)}`).join("\n")}`;
}

const some = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const times = (r: Ran) => [...(r.rows ? [some(r.rows, "test row")] : []), ...(r.alone ? [`${some(r.alone, "test")} without a row`] : [])].join(" and ");

/** All there is to say of one step, after its name. `published`: it is live already. */
function saidOf(s: GateStep, isFunction = false, published = false): string {
  const sent = s.past ? !!s.past.sends : !!s.writes && !s.audiences;
  const fate = !s.why
    ? s.gone ? `It isn't in the draft any more${s.past?.why ? "" : ", and Greenware kept no record of what it did"}` : "As it is now, it sends and writes nothing"
    : s.off ? `Stays off after go-live: ${s.off}, and golive.md doesn't change that`
    : isFunction ? "It runs for real people whenever something live calls this function"
    : s.live === false ? "Nothing turns it on at go-live, so it won't act on real people"
    : published ? null
    : s.live === null || s.live === undefined ? "Greenware couldn't read whether it runs once live, so count on it acting on real people"
    : s.audiences ? "Once live, it writes to real records in Audiences" : s.writes ? "Once live, it acts on real people" : "Once live, it runs for real people, whatever it does";
  return [
    ...(s.why ? [s.why] : []),
    ...(s.began ? ["It didn't send or write outside Clay when it was last tested, and now it does"] : []),
    ...(s.ran ? [`Already ran in tests, for ${times(s.ran)}: ${sent ? "whatever it sent has already gone out" : "if it sends or changes anything, that has already happened"}`] : s.maybe ? ["May have run in a test Greenware can't see"] : []),
    ...(s.past?.why && s.past.why !== s.why ? [`As it was then, it ${s.past.why}`] : []),
    ...(s.tested && s.why ? [`Tests ran it for ${times(s.tested)}${s.changed ? `, but ${s.changed}` : s.unrecorded ? ", but Greenware kept no record of what it was then" : s.audiences ? "" : ", when the draft or Clay showed that it sent nothing"}`] : []),
    ...(fate ? [fate] : []),
  ].join(". ");
}

/** Two steps with one name are told apart by the id Clay shows for each. */
const nameIn = (steps: readonly GateStep[], s: GateStep) => `"${s.name}"${steps.filter((x) => x.name === s.name).length > 1 ? ` (${s.id})` : ""}`;

/** Gate B's lines about those steps: each once, those known to send or write first. */
export function draftStepLines(d: DraftSteps): { text: string; warn: boolean; heading?: boolean }[] {
  const lines: { text: string; warn: boolean; heading?: boolean }[] = [];
  const began = d.steps.filter((s) => s.began);
  if (began.length) lines.push({ text: `Changed since it was tested: ${began.map((s) => nameIn(d.steps, s)).join(", ")} now ${began.length === 1 ? "sends or writes" : "send or write"} outside Clay. Find out in Clay who changed ${began.length === 1 ? "it" : "them"} and why before you approve`, warn: true });
  if (d.unread) lines.push({ text: "Greenware couldn't read all of the draft in Clay, so this list may leave out steps, or tests that already ran one. Look at the draft in Clay before you approve", warn: true });
  if (d.steps.length) {
    const n = d.steps.length;
    const live = d.steps.some((s) => s.why);
    lines.push({ text: `Not proven by a test: ${some(n, "step")} that ${n === 1 ? "sends or writes" : "send or write"}, or that Greenware can't judge. Check ${n === 1 ? "it" : "each"} before you approve${live ? "; after publishing, ops.md says how to try them on a few records first" : ""}:`, warn: true, heading: true });
  }
  for (const s of d.steps) lines.push({ text: `  ${nameIn(d.steps, s)}: ${saidOf(s, d.function)}`, warn: true });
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
  const list = buildsFunction(play.deliverable) ? draftSteps(f, play) : noteDraftSteps(f, play);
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
2. If the trigger is live, records can arrive on their own at any time. Pause it in Clay first when you want this check to come before them.
3. Open ${where} and run it on those records only.
4. Look at what arrived, in Clay and outside it, then at the runs: \`${runs}\`. Resume the trigger when both are right.
`;
}
