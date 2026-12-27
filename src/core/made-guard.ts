import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { SIGNAL_EVENT_TRIGGER } from "../clay/triggers.ts";
import { writeSignedRecord } from "./artifacts.ts";
import { allOf, type Check, checksBefore, type DraftFacts, draftFacts, draftTriggers, type DraftTrigger, draftWrites, inATest, isKnown, leavesClay, neverLive, type NeverLive, NO_ANSWER, type ReadJson, settingsStep, type Shut, shutSteps, type StepNow, stepsNow, stepsRun, stepWrites, UNREAD, type WriteKind, type WriteStep } from "./draft-reach.ts";
import type { Factory } from "./factory.ts";
import { sha256 } from "./fsutil.ts";
import { type GoLiveEdit, holds, inputKey, isRunMode, LIVE_RUN, runModeSetBy, withValueAt } from "./golive.ts";
import { canonical, verifyRecord } from "./integrity.ts";
import { type LeavingStep, personRowIds, readLedger, signalEventRowIds } from "./ledger.ts";
import { loadPlay, playDir, type PlayRef, refString } from "./play.ts";
import { type RowSource, rowSources } from "./row-source.ts";
import { loadPrereqs } from "./setup.ts";
import { snapshotOf } from "./snapshot.ts";
import { lacksTestDataset } from "./trigger-plan.ts";

/**
 * No invented fact on a real record, and none sent anywhere (ORCHID-739). A signal event Greenware made, and a test row
 * an agent typed, say things that never happened. A test runs every step for real, so before one runs, Greenware reads
 * the draft itself and finds every step the trigger can reach that isn't held off:
 *
 *   - one that may leave Clay (leavesClay)         → no made event at all, not even a made-up sample. What Greenware
 *                                                    can't tell counts; a function or an agent Clay doesn't show in
 *                                                    full does until a person declares it (read-only-functions.ts)
 *   - one that saves to Audiences                  → none either: a made-up person would be saved
 *   - an update to an Audiences record             → the made-up sample only, never a real record; and none when
 *                                                    something live may start from Audiences (inATest)
 *   - none of these                                → a real record
 *
 * Rows an agent typed and tests of one step follow the same rule, on every play.
 *
 * What a step does, and which steps a run reaches, is read by draft-reach.ts. This file decides what that allows.
 *
 * Build is held to the writes Greenware knows first (ungatedWrites), so a finished draft rarely meets those in Verify.
 * It is applied again, and strictly, when the events are made (made-events.ts), and in clayx just before anything asks Clay to run one, because Build may have
 * changed the draft in between.
 */

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const nameOf = (w: WriteStep) => `"${w.name.replace(/\s+/g, " ").replaceAll('"', "'").slice(0, 100)}"`;

/** The heaviest of these, the first of its kind: the one a rule and a message are about. */
const WEIGHT: Record<WriteKind, number> = { changes: 0, unsure: 1, unread: 2, unproven: 3, saves: 4, spreads: 5, sends: 6 };
const heaviest = (steps: readonly WriteStep[]): WriteStep | null => steps.reduce<WriteStep | null>((w, s) => (!w || WEIGHT[s.kind] > WEIGHT[w.kind] ? s : w), null);
/** What not even a made-up sample may run through. */
const stopsSample = (w: WriteStep): boolean => leavesClay(w) || w.kind === "saves";

// ---------------------------------------------------------------------------------------------------------------------
// What Build is held to

const LIVE = /^(?:live|prod|production)$/i;
const TEST = /^(?:test|testing|dry[\s_-]?run|draft|sandbox|staging)$/i;
const OFF = /^(?:off|no|none|never|false|disabled|closed|hold|held|paused)$/i;
const LIVE_KEY = /run[\s_-]?mode|(?:^|[\s_-])(?:live|production)(?:$|[\s_-])/i;
const says = (is: RegExp, v: unknown) => typeof v === "string" && is.test(v.trim());

/**
 * Whether a check is the live-run one, which golive.md has to turn: it asks for "live", or holds the step off with its
 * own value until then. A kill switch that a person turns later isn't one.
 */
export const isLiveRun = (c: Check): boolean =>
  c.onDefault
    ? says(TEST, c.wanted) || (c.operator === "NotEqual" && says(LIVE, c.wanted)) || (c.operator === "False" && LIVE_KEY.test(c.input))
    : says(LIVE, c.wanted) || (c.operator === "True" && LIVE_KEY.test(c.input)) || (says(OFF, c.wanted) && says(LIVE, c.held));

/** A check of the run mode, by the name it goes by in the check or where the check reads it: a gate's `mode` may read `$.run_mode`. */
const ofRunMode = (c: Check): boolean => isRunMode(c.input) || (!!c.setting && isRunMode(c.setting.key));

/**
 * A check of the run mode for a mode of its own, such as "backfill". Another word for live is no such mode: one draft
 * has one word for it, and golive.md sets "live" (runModeErrors).
 */
const otherMode = (c: Check): boolean => ofRunMode(c) && !c.onDefault && c.operator === "Equal" && typeof c.wanted === "string" && !says(LIVE, c.wanted);

/**
 * What nobody can mean to leave off once live: steps that a check of the run mode shuts in the tested draft and still
 * with golive.md's edits in. Any other switch may be a person's to turn later, whatever it's called or asks for. Steps
 * that wait for a run mode of their own only count when nothing else in the draft sends or writes.
 */
function neverOpened(tested: unknown, live: unknown, facts: DraftFacts): NeverLive[] {
  const shut = (is: (c: Check) => boolean) => neverLive(tested, live, facts, is).filter((x) => !x.own);
  const all = shut(ofRunMode);
  if (!all.some((x) => x.checks.some(otherMode))) return all;
  const ids = new Set(all.flatMap((x) => (x.caller ? [x.caller] : x.steps.map((s) => s.id))));
  return stepsNow(live, facts).some((s) => !ids.has(s.id) && s.writes.some(isKnown)) ? shut((c) => ofRunMode(c) && !otherMode(c)) : all;
}

/** The draft with golive.md's edits of its steps, as Publish leaves it. An edit that doesn't fit is left out: Build's own check names it. `onlyWhereFrom`: so is one whose old value isn't there. */
export function withGoLive(graph: unknown, edits: readonly GoLiveEdit[], onlyWhereFrom = false): unknown {
  if (!isRecord(graph)) return graph;
  return { ...graph, nodes: list(graph.nodes).map((n) => edits.reduce<unknown>((body, e) => {
    if (e.target.kind !== "node" || e.target.name !== n.name || (onlyWhereFrom && !holds(body, e.path, e.from))) return body;
    try {
      return withValueAt(body, e.path, e.to);
    } catch {
      return body;
    }
  }, n)) };
}

const quote = (s: string) => `"${s.replace(/\s+/g, " ").replaceAll('"', "'").slice(0, 100)}"`;
const names = (all: readonly string[]) => `${all.slice(0, 5).join(", ")}${all.length > 5 ? ` and ${all.length - 5} more` : ""}`;

/** What golive.md gives Build to hold a step off with: the value it changes, in a gate's own rule or in a step before one. */
interface Switch { edit: GoLiveEdit; step: string; input?: string }
const switchesOf = (edits: readonly GoLiveEdit[]): Switch[] => edits.flatMap((edit): Switch[] => {
  if (edit.target.kind !== "node") return [];
  const step = edit.target.name;
  if (edit.path[0] === "rulesConditionalConfig") return [{ edit, step }];
  const input = edit.path.find((_, i) => /^(?:merge)?inputMappingConfig$/i.test(edit.path[i - 1] ?? ""));
  return input && (LIVE_KEY.test(input) || says(LIVE, edit.to)) ? [{ edit, step, input }] : [];
});

/** How Build holds a step off, with the exact steps and values. Only golive.md, which Gate A approved, can turn it on again. */
function howToHold(graph: unknown, w: WriteStep, edits: readonly GoLiveEdit[], ref: string): string {
  const switches = switchesOf(edits);
  const checks = w.id ? checksBefore(graph, w.id) : [];
  const step = nameOf(w);
  const source = (c: Check) => (!c.from ? "the row or a workflow input" : `${quote(c.from.name)}${c.from.nodeType === "code" ? ", a code step that does more than hold fixed values" : ""}`);
  // A code step can fail and leave the value empty, so only a merge step keeps a rule true.
  const own = (c: Check, value: unknown) => (c.onDefault ? "a merge step. " : `a merge step, or a code step whose whole code is this:\n${settingsStep(c.input, value)}\n`);
  for (const c of checks) {
    const opens = switches.find((s) => s.step === c.gate && isDeepStrictEqual(s.edit.from, c.wanted));
    if (opens) return `${quote(c.gate)} is meant to hold it off until golive.md changes ${JSON.stringify(c.wanted)} to ${JSON.stringify(opens.edit.to)} there, but its ${c.input} comes from ${source(c)}, so Greenware can't tell what it says in a test. Put ${c.input} = ${JSON.stringify(opens.edit.to)} in a step of its own before ${quote(c.gate)}, and have ${quote(c.gate)} read ${c.input} from it. That step is ${own(c, opens.edit.to)}Leave the rule's own value at ${JSON.stringify(c.wanted)}: golive.md changes it. List the new step and the connection it replaces in build.json planDeltas (node-added, edge-removed)`;
  }
  for (const c of checks) {
    const sets = switches.find((s) => s.input && inputKey(s.input) === inputKey(c.input) && s.step !== c.gate);
    if (sets) return `${quote(c.gate)} is meant to hold it off, but its ${c.input} comes from ${source(c)}, so Greenware can't tell what it says in a test. Have ${quote(c.gate)} read ${c.input} from ${quote(sets.step)}, where golive.md changes it from ${JSON.stringify(sets.edit.from)} to ${JSON.stringify(sets.edit.to)}, and make ${JSON.stringify(sets.edit.from)} the only value that step gives it`;
  }
  const [sets] = switches.filter((s) => s.input);
  if (sets) return `Reach it only through a rules conditional: one rule, ${sets.input} Equal ${JSON.stringify(sets.edit.to)}, with ${step} wired to that rule's route and not to the default one. Read ${sets.input} from ${quote(sets.step)}, where golive.md changes it from ${JSON.stringify(sets.edit.from)} to ${JSON.stringify(sets.edit.to)}, and make ${JSON.stringify(sets.edit.from)} the only value that step gives it. One read from a row or a workflow input holds nothing off`;
  const [opens] = switches;
  if (opens) return `golive.md turns ${quote(opens.step)} on: reach ${step} only through that rule's route, not through the default one`;
  return `golive.md changes nothing that would turn ${step} on after Gate B, and ${reopenWith(ref, `hold ${step.replaceAll('"', "'")} off until go-live, with an edit in golive.md`)}`;
}

/** How a check says that no Build can pass it: golive.md would have to change, and only Plan writes that. The person's command follows. */
const ONLY_PLAN = "only Plan writes golive.md, so Build can't settle this";
const PERSON = "A person runs: ";
const reopenA = (ref: string): string => `${ONLY_PLAN}. A person runs: gw reopen ${ref} --gate A --comment "`;

/** That, with a command to paste: a step's name is the agent's text, so nothing a shell would act on stays in it. */
const reopenWith = (ref: string, words: string): string => `${reopenA(ref)}${words.replace(/["\\`$!\p{C}\s]+/gu, " ").trim()}"`;

/** The command a person runs when only a new plan can settle one of these errors, or null when Build can settle them. Only a whole command of this play's counts, at the end of its error. */
export function newPlanCommand(ref: string, errors: readonly string[]): string | null {
  const start = reopenA(ref);
  const words = errors.flatMap((e) => (e.includes(start) ? [e.slice(e.lastIndexOf(start) + start.length)] : [])).find((w) => /^[^"\\`$!\p{C}]+"$/u.test(w));
  return words === undefined ? null : start.slice(start.indexOf(PERSON) + PERSON.length) + words;
}

/**
 * Why Build isn't done: every step known to send or write that a test would really run (ORCHID-739). On a signal that is
 * every write, because its tests run on invented events. Any other play is tested on real records, so what counts is
 * what is known to leave Clay. Only what the draft itself fixes holds one off, on every play.
 *
 * A step Greenware can't judge isn't Build's mistake: a lookup put behind a gate that nothing opens would never run
 * live, which is worse than one that was never tested. Nothing invented runs through it, and Gate B says so (liveSteps).
 */
export function ungatedWrites(graph: unknown, facts: DraftFacts, signal: boolean, edits: readonly GoLiveEdit[] = []): string[] {
  const writes = draftWrites(graph, null, facts).filter((w) => isKnown(w) && (signal || leavesClay(w)));
  return [...new Map(writes.map((w) => [`${w.name}\n${w.why}`, w])).values()].map((w) =>
    `The draft's step ${nameOf(w)} ${w.why}, and nothing holds it off in a test. ${/isn't fixed at GET/.test(w.why) ? "If it only looks something up, fix its method at GET and it needs no gate. Otherwise: " : ""}${howToHold(graph, w, edits, `${facts.client}/${facts.play}`)}`);
}

/** An input of a gate, with the setting it reads when that has another name. */
const inputOf = (c: Check) => (c.setting && c.setting.key !== c.input ? `${c.input} (${c.setting.key}${c.setting.step ? ` in ${quote(c.setting.step)}` : ""})` : c.input);
const heldBy = (c: Check) => `${inputOf(c)} is ${JSON.stringify(c.held)} and ${quote(c.gate)} ${c.onDefault ? `sends ${c.operator === "Equal" ? JSON.stringify(c.wanted) : "that"} another way` : c.operator === "Equal" ? `asks for ${JSON.stringify(c.wanted)}` : "asks for something else"}`;

/** Why a step behind a check of the run mode would never run: golive.md changes nothing that opens it, so nobody would ever see it work. */
export function neverLiveErrors(graph: unknown, facts: DraftFacts, edits: readonly GoLiveEdit[]): string[] {
  const switches = switchesOf(edits);
  /** The steps golive.md sets a run mode in, and what to. */
  const modes = switches.flatMap((s) => (s.input ? runModeSetBy(s.edit).map((value) => ({ ...s, input: s.input!, value })) : []));
  const sets = modes.find((m) => m.value === LIVE_RUN);
  return neverOpened(graph, withGoLive(graph, edits), facts).map((x) => {
    const c = x.checks[0]!;
    const all = names(x.steps.map((s) => quote(s.name)));
    const never = `${all}${x.inside ? `, in the function ${quote(x.inside)} calls,` : ""} would never run live: `;
    const writes = x.steps.filter((s) => s.write);
    // Build can't change a function: all it has is what the call passes, for whatever the check holds off in there.
    const acts = x.inside ? x.steps : writes;
    const writing = names(acts.map((s) => quote(s.name)));
    const key = c.setting?.key ?? c.input;
    // What golive.md sets the run mode this gate reads to; one in another step counts only when no edit says "live".
    const own = modes.filter((m) => m.step === c.from?.name);
    // golive.md itself is at fault, so nothing Build does opens the gate. When it says "live", the gate is, and Build has it.
    const wrong = own.length || !sets ? (own.length ? own : modes).find((m) => m.value !== LIVE_RUN) : undefined;
    if (acts.length && wrong) {
      return `${never}golive.md sets ${wrong.input} to ${JSON.stringify(wrong.value)}, and ${quote(c.gate)} asks for ${c.onDefault ? "something else" : JSON.stringify(c.wanted)}. ${reopenWith(`${facts.client}/${facts.play}`, `have golive.md set ${wrong.input} to ${LIVE_RUN}`)}`;
    }
    const opens = own.some((m) => m.value === LIVE_RUN);
    const rule = switches.find((s) => !s.input);
    const fix = [
      ...(acts.length < x.steps.length ? [`A step that isn't known to send or write needs no gate: take ${acts.length ? "any such step" : all} off that route`] : []),
      ...(!acts.length ? [] : [x.inside && c.held === LIVE_RUN ? `${writing}: the call already passes "${LIVE_RUN}", and ${reopenWith(`${facts.client}/${facts.play}`, `have golive.md give ${quote(x.inside).replaceAll('"', "'")} the ${key} that the check in its function asks for`)}`
        : x.inside && sets ? `${writing}: have ${quote(x.inside)} pass ${sets.input} from ${quote(sets.step)}${key === sets.input ? "" : ` as its ${key}`}, which golive.md changes from ${JSON.stringify(sets.edit.from)} to ${JSON.stringify(sets.edit.to)}`
        : opens ? `${writing}: have ${quote(c.gate)} lead there when ${c.input} is Equal "${LIVE_RUN}", the value golive.md sets`
        : sets ? `${writing}: have ${quote(c.gate)} read ${sets.input} from ${quote(sets.step)}, which golive.md changes from ${JSON.stringify(sets.edit.from)} to ${JSON.stringify(sets.edit.to)}`
        : rule && !x.inside ? `${writing}: golive.md turns ${quote(rule.step)} on, so reach ${acts.length === 1 ? "it" : "them"} through that rule's route instead of ${quote(c.gate)}'s`
        : `${writing}: ${reopenWith(`${facts.client}/${facts.play}`, `add the go-live edit that opens ${quote(c.gate).replaceAll('"', "'")}`)}`]),
    ];
    return `${never}${heldBy(c)}${opens ? "" : ", and golive.md doesn't change that"}. ${fix.join(". ")}`;
  });
}

/** What keeps a step off once the play is live, as a clause, and how a person turns it on then, when they can. */
export interface Off { why: string; how?: string }
const said = (v: unknown) => (v === null || v === undefined || v === "" ? "empty" : (JSON.stringify(v) ?? "set").replace(/\s+/g, " ").slice(0, 80));
/** The value a check has to find for the step behind it to run, or null when it is any other than `wanted`. */
const opensWith = (c: Check): string | null => {
  if (c.operator === "True" || c.operator === "False") return String((c.operator === "True") !== c.onDefault);
  return (c.operator === "Equal") !== c.onDefault ? said(c.wanted) : null;
};
function offOf(shut: Shut | undefined): Off {
  const checks = shut?.checks ?? [];
  if (!checks.length) return { why: "the values in the draft hold it off", how: "To turn it on later, change in Clay what holds it off, then publish there" };
  const input = (c: Check) => `\`${(c.setting?.key ?? c.input).replace(/\s+/g, " ").replaceAll("`", "'").slice(0, 80)}\``;
  const needs = (c: Check) => opensWith(c) ?? `anything but ${said(c.wanted)}`;
  const inIt = (step: string, c: Check) => `${quote(step)}${c.in ? ` of the function ${quote(c.in)} calls` : ""}`;
  const at = (c: Check) => (c.setting?.step ? `in ${inIt(c.setting.step, c)}` : `where ${quote(c.setting?.call ?? c.gate)} calls its function${c.in ? `, in the function ${quote(c.in)} calls` : ""}`);
  // The name a check has for a value may be its own, so only a setting that is there is named. Without one, the check itself says where to look.
  const set = checks.flatMap((c) => (c.setting ? [`${input(c)} to ${needs(c)} ${at(c)}`] : []));
  const look = checks.filter((c) => !c.setting).map((c) => `look at where ${inIt(c.gate, c)} gets ${input(c)} from, and make it ${needs(c)} there`);
  const turn = [...(set.length ? [`set ${[...new Set(set)].join(" and ")}`] : []), ...new Set(look)].join(" and ");
  // A run has one mode: turning this one on would turn off what needs "live".
  const mode = checks.find(otherMode);
  return {
    why: [...new Set(checks.map((c) => `${input(c)} is ${said(c.held)} and the step needs ${needs(c)}`))].join(", and "),
    how: mode ? `It runs only while ${input(mode)} is ${needs(mode)}, and then the steps that need "live" don't` : `To turn it on later, in Clay ${turn}, then publish there`,
  };
}

/** The same steps by id, with how the draft holds each: Build, Gate B and Publish refuse them. Any other switch may be one a person turns on later, so Gate B shows what it keeps off. */
function neverById(tested: unknown, live: unknown, facts: DraftFacts): Map<string, string> {
  const out = new Map<string, string>();
  // A switch on a called function decides whether that call writes, not whether the step is reached.
  for (const x of neverOpened(tested, live, { ...facts, switches: [] })) {
    const why = heldBy(x.checks[0]!);
    if (!x.inside) for (const s of x.steps) out.set(s.id, why);
    else if (x.steps.some((s) => s.write) && !out.has(x.caller!)) out.set(x.caller!, `in the function it calls, ${why}`);
  }
  return out;
}

/** A step that may write or send, as it is now, and what becomes of it when the play goes live. */
export interface LiveStep extends Omit<StepNow, "writes"> {
  why: string;
  /** It is known to send or write. Without it, Greenware can't tell. */
  writes?: true;
  /** All it does is write to Clay's own Audiences. */
  audiences?: true;
  /** What the body of its call says of the mode once golive.md's edits are in, when that is "test". */
  testBody?: string;
  /** Whether a run gets to it once golive.md's edits are in; null when that can't be read. */
  live: boolean | null;
  /** Why it stays off when the play is live. */
  off?: Off;
  /** It stays off because of the run mode, which nobody can mean: how the draft holds it. */
  never?: string;
  /** Steps held off in the functions it calls, while it runs itself. */
  within?: { id: string; name: string; why: string; writes?: true; off: Off }[];
  /** It does nothing now: all it could do is `within`. */
  quiet?: true;
}
/**
 * Every step of the finished draft that may write or send, for Gate B and ops.md, judged with golive.md's edits in and
 * nothing holding it off. `edits` is null when golive.md can't be read. Null when the draft can't.
 */
export function liveSteps(graph: unknown, facts: DraftFacts, edits: readonly GoLiveEdit[] | null): LiveStep[] | null {
  if (!isRecord(graph) || !Array.isArray(graph.nodes) || !graph.nodes.every(isRecord)) return null;
  const live = edits?.length ? withGoLive(graph, edits) : graph;
  const reached = edits && draftWrites(live, null, facts);
  const runs = reached && !reached.some((w) => !w.id) ? new Set(reached.map((w) => w.id)) : null;
  const shut = runs ? shutSteps(live, facts) : new Map<string, Shut>();
  // A Publish that stopped halfway left golive.md's values in the draft. What only a test runs was open before them.
  const tested = edits?.length ? withGoLive(graph, edits.map((e) => ({ ...e, from: e.to, to: e.from })), true) : graph;
  const never = runs ? neverById(tested, live, facts) : new Map<string, string>();
  const inTests = runs && tested !== live ? new Set(draftWrites(tested, null, facts).map((w) => w.id)) : new Set<string>();
  // The same steps in the same order: an edit changes a step's settings, never which steps there are.
  const then = live === graph ? null : stepsNow(live, facts);
  return stepsNow(graph, facts).flatMap(({ writes: own, ...now }, i): LiveStep[] => {
    const writes = then?.[i]?.writes ?? own;
    const outside = writes.filter(leavesClay);
    const worst = heaviest(outside.filter(isKnown)) ?? heaviest(outside) ?? heaviest(writes);
    const runsNow = !!runs?.has(now.id);
    // A step that is off with all it calls is one line; one that runs, or does nothing itself, names what is off in there.
    const within = runsNow || !worst ? (shut.get(now.id)?.within ?? []).map((w) => ({ id: w.id, name: w.name, why: allOf(w.writes), ...(w.writes.some(isKnown) ? { writes: true as const } : {}), off: offOf({ checks: w.checks, inside: now.name }) })) : [];
    if (!worst) return within.length ? [{ ...now, why: within[0]!.why, live: false, within, quiet: true as const }] : [];
    return [{
      ...now, why: allOf(writes), live: runs && runs.has(now.id),
      ...(isKnown(worst) ? { writes: true as const } : {}), ...(outside.length ? {} : { audiences: true as const }), ...(worst.testBody ? { testBody: worst.testBody } : {}),
      ...(runs && !runsNow ? { off: inTests.has(now.id) ? { why: "it runs only in tests" } : offOf(shut.get(now.id)), ...(never.has(now.id) ? { never: never.get(now.id)! } : {}) } : {}),
      ...(within.length ? { within } : {}),
    }];
  });
}

/** What a run is never charged for: Clay prices what a step calls, and these call nothing. */
const FREE: ReadonlySet<unknown> = new Set(["trigger", "code", "conditional", "delay", "merge"]);

/**
 * The steps that publishing turns on and no whole test of the draft ran: behind a check that golive.md opens, or a call it
 * takes out of its dry run. What the tests measured has none of their cost in it. Null when that can't be read.
 */
export function onlyLive(graph: unknown, facts: DraftFacts, edits: readonly GoLiveEdit[]): { id: string; name: string }[] | null {
  if (!edits.length) return [];
  if (!isRecord(graph)) return null;
  const live = withGoLive(graph, edits);
  // As in liveSteps: a Publish that stopped halfway left golive.md's values in the draft.
  const tested = withGoLive(graph, edits.map((e) => ({ ...e, from: e.to, to: e.from })), true);
  const [on, before] = [stepsRun(live), stepsRun(tested)];
  if (!on || !before) return null;
  const acts = (of: unknown) => new Set(draftWrites(of, null, facts).flatMap((w) => (w.id ? [w.id] : [])));
  const [now, then] = [acts(live), acts(tested)];
  return list(graph.nodes).filter((n) => !FREE.has(n.nodeType)).flatMap((n) => {
    const id = String(n.id ?? n.nodeId ?? "");
    return (on.has(id) && !before.has(id)) || (now.has(id) && !then.has(id)) ? [{ id, name: typeof n.name === "string" && n.name.trim() ? n.name : id }] : [];
  });
}

export type EventSource = "records" | "sample" | "none";
export interface EventRule {
  use: EventSource;
  /** Why it isn't a real record, as a sentence without its full stop. */
  why?: string;
  /** The command that settles it, when a person may declare what stands in the way read-only. */
  say?: string;
  /** Only a read that failed just now stands in the way: ask again. */
  failed?: true;
}

const RANK: Record<EventSource, number> = { records: 0, sample: 1, none: 2 };
/** The stricter of two. Of two alike, the one that asking again won't change. */
export const stricter = (a: EventRule, b: EventRule): EventRule => (RANK[b.use] > RANK[a.use] || (b.use === a.use && !!a.failed && !b.failed) ? b : a);

/** What decides among the steps that stand in the way of a test: one that asking again won't change comes first. */
const deciding = (writes: readonly WriteStep[]): WriteStep | null => heaviest(writes.filter((w) => !w.failed)) ?? heaviest(writes);

/** What an event sent to this trigger may be made from, for the draft in `graph`. */
export function eventRule(graph: unknown, trigger: readonly string[], facts: DraftFacts): EventRule {
  if (graph === undefined) return { use: "none", why: `${NO_ANSWER} the draft just now`, failed: true };
  const found = draftWrites(graph, trigger, facts);
  // What else is live is read only when it decides.
  const writes = found.some(stopsSample) ? found : inATest(found, facts);
  const worst = deciding(writes.filter(stopsSample)) ?? heaviest(writes);
  if (!worst) return { use: "records" };
  if (!stopsSample(worst)) return { use: "sample", why: whyNot(worst) };
  if (worst.failed) return { use: "none", why: whyNot(worst), failed: true };
  const others = [...new Set(writes.filter((w) => stopsSample(w) && w !== worst && w !== UNREAD).map(nameOf))].filter((n) => n !== nameOf(worst));
  return { use: "none", ...(worst.say ? { say: worst.say } : {}), why: `${whyNot(worst)}${others.length ? `. The same goes for ${others.slice(0, 5).join(", ")}${others.length > 5 ? ` and ${others.length - 5} more` : ""}` : ""}` };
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
  /** The command that lets Greenware make them after all: `gw client read-only …`. */
  say: z.string().optional(),
  /** What the events were made for: the plan's cases, the parts of an event the build reads and the people watched. Another key means make them again. */
  key: z.string(),
  /** Digest of the audiences the signals watch, their filters and the golden records. A record without it is from an older gw. */
  people: z.string().optional(),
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
  /** An approval of a test Greenware has no matching receipt of, so what it carries is unknown. */
  unrecorded?: boolean;
  /** A person asked for it. Their own typed rows are their call. */
  human: boolean;
  /** An approval of a test that a person started themselves. */
  theirs?: boolean;
}
export interface TestRefusal { code: string; message: string; hint: string; retryable: boolean }

const HINT = "don't look for another way to run it. Mark the assertions that need it unverified, with this reason as the evidence, and go on. To make a write testable, Build reaches it only through a rules route on run_mode = live and sets run_mode to a fixed \"test\" in a merge step. A lookup Greenware can't judge needs no gate: it stays untested, and Gate B says so";
/** Its receipt is missing, which the next one's won't be. */
const anew = (call: TestCall): string => (call.unrecorded ? `start the test again and decide the request that one gets. If it is refused too, ${HINT}` : HINT);
const AGAIN = "retry in a moment; if it keeps failing, mark what it would test unverified and go on";
const unreadable = (what: string): TestRefusal => ({
  code: "made_event_unverifiable", retryable: true, message: `${what} can't be read, so whether this test would save or send something invented is unknown`, hint: AGAIN,
});
/** Refused only for a read that failed just now: nothing is known against the test, and nothing for it. */
const noAnswerYet = (why: string): TestRefusal => ({ code: "made_event_unverifiable", retryable: true, message: `${why}. Whether this test would save or send something invented is unknown, so it wasn't started`, hint: AGAIN });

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
  // A person's own typed rows are their call, but a test of an agent's that Clay held is judged whoever approves it:
  // the request needn't tell them what it would run on. A function's draft has no Gate A plan or trigger of its own.
  const human = call.human && !(call.command === "approvals approve" && !call.theirs);
  if (!signalPlay && (human || loadPlay(f, play).deliverable !== "workflow")) return null;
  const rec = loadMadeEvents(f, play);
  const made = rec ? [...rec.events, ...rec.earlier] : [];
  const readGraph = () => read(["workflows", "graph", "get", call.workflowId, "--mode", "full"]);
  if (call.nodeId !== undefined) return human ? null : stepRefusal(f, play, call, readGraph(), made, draftFacts(f, play, read), signalPlay);

  const first = readGraph();
  // Nothing in it can write, whatever a row says.
  if (!signalPlay && isRecord(first) && !draftWrites(first, null, draftFacts(f, play, read)).length) return null;
  const triggers = draftTriggers(first, read, false);
  if (!triggers) return made.some((e) => e.recordId !== null) || !human ? unreadable("the draft") : null;
  const theirs = new Set([...signalEventRowIds(f, play.client, refString(play), f.config.clay), ...personRowIds(f, play.client, refString(play), f.config.clay)]);
  const samples = new Set(made.flatMap((e) => (e.recordId === null && e.rowId ? [e.rowId] : [])));
  const known = new Set(made.flatMap((e) => (e.recordId !== null && e.rowId ? [e.rowId] : [])));
  const sourceOf = rowSources(f, play, call.workflowId);
  const sent: { trigger: DraftTrigger; sample: boolean; from: RowSource }[] = [];
  for (const t of triggers) {
    // A whole run that reuses another one's data names no row to look up.
    if (call.typed || call.sourceRun !== undefined) {
      sent.push({ trigger: t, sample: false, from: "typed" });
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
      const from = sourceOf(r);
      if ((call.rows && !call.rows.includes(id)) || theirs.has(id) || (!t.signal && (from === "real" || from === "person"))) continue;
      const sample = samples.has(id);
      if (sample || !human || known.has(id) || str(r.label).startsWith(MADE_LABEL)) sent.push({ trigger: t, sample, from });
    }
  }
  if (!sent.length) return null;
  // Read again, last: the draft may have changed while its rows were read, and this is the one that runs.
  const graph = readGraph();
  if (!isRecord(graph)) return unreadable("the draft");
  const facts = draftFacts(f, play, read);
  for (const { trigger, sample, from } of sent) {
    if (trigger.signal) {
      const rule = eventRule(graph, trigger.ids, facts);
      if (rule.use === "records" || (rule.use === "sample" && sample)) continue;
      if (rule.failed) return noAnswerYet(rule.why!);
      return { code: "made_event_write", retryable: false, hint: HINT, message: `${rule.why}. This test holds an event nobody observed${sample ? "" : " on a record that isn't Greenware's sample: the run could save an invented fact to a real person or company"}` };
    }
    // A typed row may name a real record, so an update counts too.
    const worst = deciding(draftWrites(graph, trigger.ids, facts));
    if (worst?.failed) return noAnswerYet(whyNot(worst));
    if (worst) return { code: "made_event_write", retryable: false, hint: anew(call), message: `${whyNot(worst)}. This test holds a row ${notReal(from, refString(play))}, so what it says may never have happened: the run could save or send it` };
  }
  return null;
}

/**
 * The steps a test may run that could do something outside Clay, on the draft as it is when the test starts. Undefined
 * when that can't be read, or the play builds no workflow.
 */
export function stepsThatLeave(f: Factory, play: PlayRef, call: TestCall, read: ReadJson): LeavingStep[] | undefined {
  if (loadPlay(f, play).deliverable !== "workflow") return undefined;
  const graph = read(["workflows", "graph", "get", call.workflowId, "--mode", "full"]);
  if (!isRecord(graph) || !Array.isArray(graph.nodes)) return undefined;
  const facts = draftFacts(f, play, read);
  const one = (id: string, after: boolean) => stepWrites(graph, id, after, facts);
  let found = call.nodeId !== undefined ? one(call.nodeId, call.fromHere === true) : draftWrites(graph, null, facts);
  // Its connections can't be followed: any step may run, and Clay's record of the run says which did.
  if (!found || found.some((w) => !w.id)) found = list(graph.nodes).flatMap((n) => one(str(n.id) || str(n.nodeId), false) ?? []);
  const line = (v: string, max: number) => {
    const one = v.replace(/[\s\p{C}]+/gu, " ").trim();
    return one.length > max ? `${one.slice(0, max)}…` : one;
  };
  const steps = new Map<string, WriteStep[]>();
  for (const w of found) if (leavesClay(w) && w.id) steps.set(w.id, [...(steps.get(w.id) ?? []), w]);
  // The record of a step says all it may do, cut only where it would be longer than anyone reads, and then marked.
  return [...steps].map(([id, writes]) => ({ id, name: line(writes[0]!.name, 100), why: line(allOf(writes), 1200), ...(writes.some((w) => w.kind === "sends") ? { sends: true as const } : {}) }));
}

const startOf = (args: string[]) => args.slice(0, 3).join(" ");
const flagIn = (args: string[], name: string) => args.flatMap((a, i) => (a === name ? [args[i + 1] ?? ""] : a.startsWith(`${name}=`) ? [a.slice(name.length + 1)] : [])).at(-1);

/**
 * The test rows a run was started on, from Greenware's own receipts, or why its data counts as typed. A run that reused
 * another holds that one's data, so `follow` goes back to the first.
 */
function ranOn(f: Factory, play: PlayRef, run: string, follow: boolean): { rows: string[] } | { why: string } {
  const calls = readLedger(f, play.client).calls.filter((c) => c.play === refString(play) && c.mode === f.config.clay);
  const seen = new Set<string>();
  for (let id = run; !seen.has(id); ) {
    seen.add(id);
    // Only the call that started it counts: a line that lists a run says nothing about its data. An older gw's line has
    // no `started`, and only a run of test rows named its rows.
    const receipt = calls.find((c) => (c.started !== undefined ? c.started?.includes(id) : startOf(c.args) === "workflows test-data run" && c.testRuns?.some((r) => r.runId === id)));
    if (!receipt) break;
    const start = startOf(receipt.args);
    // An approval names only its request, so its receipt keeps what that held.
    const { held } = receipt;
    if (held?.typed || start === "workflows runs test" || receipt.args.some((a) => /^--inputs?(?:=|$)/.test(a))) return { why: `The run it reuses (${id}) was started with typed inputs` };
    const row = receipt.testRuns?.find((r) => r.runId === id)?.rowId;
    // Without its own row, any of the rows the call named may be the one.
    const rows = row ? [row] : start === "workflows test-data run" ? flagIn(receipt.args, "--rows")?.split(",").map((r) => r.trim()).filter(Boolean) : held?.rows;
    if (rows?.length) return { rows };
    const source = start === "workflows nodes test" ? flagIn(receipt.args, "--source-run") : held?.sourceRun;
    if (!source || !follow) break;
    id = source;
  }
  return { why: `Greenware has no record of what the run it reuses (${run}) ran on` };
}

/** What is wrong with a row that isn't proven real, after "a row". A person can always vouch for rows of their own. */
const notReal = (from: RowSource, ref: string): string =>
  from === "csv" ? `of a CSV file that Greenware can't show to be a person's own list (a person who knows the rows adds them with gw test-data ${ref} add --rows '[{"inputs":{…}}]')`
  : from === "run" ? "copied from a run, and Clay doesn't say which data that one ran on"
  : "that an agent typed";

/** Which of these rows are neither a real record nor a person's own, as Clay lists them now, and why. Undefined when a read failed. */
function typedRows(f: Factory, play: PlayRef, workflowId: string, rows: string[], graph: unknown, read: ReadJson): { id: string; from: RowSource | "gone" }[] | undefined {
  const theirs = new Set([...signalEventRowIds(f, play.client, refString(play), f.config.clay), ...personRowIds(f, play.client, refString(play), f.config.clay)]);
  const left = new Map<string, RowSource | "gone">(rows.filter((id) => !theirs.has(id)).map((id) => [id, "gone"]));
  if (!left.size) return [];
  const sourceOf = rowSources(f, play, workflowId);
  const triggers = draftTriggers(graph, read, false);
  if (!triggers) return undefined;
  for (const t of triggers) {
    if (t.signal) continue;
    const data = read(["workflows", "test-data", "list", workflowId, "--trigger", t.id]);
    if (isRecord(data) && Array.isArray(data.data)) {
      for (const r of list(data.data)) if (left.has(str(r.id))) left.set(str(r.id), sourceOf(r));
    } else if (!lacksTestDataset(str(t.settings.triggerType))) return undefined;
  }
  return [...left].flatMap(([id, from]) => (from === "real" || from === "person" ? [] : [{ id, from }]));
}

/** A step test takes no route and may bring its own inputs, so nothing the draft fixes holds a write off (stepWrites). */
function stepRefusal(f: Factory, play: PlayRef, call: TestCall, graph: unknown, made: readonly MadeEvent[], facts: DraftFacts, signalPlay: boolean): TestRefusal | null {
  const writes = stepWrites(graph, call.nodeId!, call.fromHere === true, facts);
  if (writes && !writes.length) return null;
  // Typed inputs are invented whichever run the call also names. Otherwise the reused run says whose facts these are.
  const source = call.unrecorded ? { why: "Greenware has no receipt that shows what this held test runs on, so its inputs count as typed" }
    : call.typed || !call.sourceRun ? { why: "The inputs were typed for this test" } : ranOn(f, play, call.sourceRun, !signalPlay);
  let why = "why" in source ? source.why : "This play is tested on events nobody observed";
  let sample = false;
  if ("rows" in source && signalPlay) {
    const theirs = signalEventRowIds(f, play.client, refString(play), f.config.clay);
    if (source.rows.every((id) => theirs.has(id))) return null;
    sample = source.rows.every((id) => made.some((e) => e.rowId === id && e.recordId === null));
  } else if ("rows" in source) {
    const typed = typedRows(f, play, call.workflowId, source.rows, graph, facts.read);
    if (!typed) return unreadable("the draft's test rows");
    if (!typed.length) return null;
    const { id, from } = typed[0]!;
    why = from === "gone"
      ? `The run it reuses (${call.sourceRun}) ran on the test row ${id}, which isn't in the draft's test data any more, so Greenware can't tell whether it was real`
      : `The run it reuses (${call.sourceRun}) holds a row ${notReal(from, refString(play))}`;
  }
  if (!writes) return unreadable("the step's place in the draft");
  const worst = deciding(sample ? inATest(writes, facts).filter(stopsSample) : writes);
  if (!worst) return null;
  if (worst.failed) return noAnswerYet(whyNot(worst));
  return {
    code: "made_event_write", retryable: false, hint: anew(call),
    message: `The step ${nameOf(worst)} ${worst.why}, and nothing that holds it off in the draft holds in a test of one step. ${why}, so the test could save or send something that never happened`,
  };
}
