import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withoutCostCaps } from "./credits.ts";
import type { Factory } from "./factory.ts";
import { type Approved, approvedOf, expectedStopLines, type StopLine, stopReview } from "./expected-stops.ts";
import { failedBefore, unreadBefore } from "./failed-checks.ts";
import { readJson, sha256, writeAtomic } from "./fsutil.ts";
import { firstRuns, publishStarts } from "./first-run.ts";
import { goLiveView } from "./golive.ts";
import { madeEventRows } from "./made-events.ts";
import { buildsFunction } from "./pipeline.ts";
import { playDir, type PlayRef, refString } from "./play.ts";
import { oneLine } from "./reasons.ts";
import { type Assertion, Contract, type PlayState, Verification } from "./schemas.ts";
import { SOME_ERROR } from "./error-kind.ts";
import { errorShown } from "./plan-text.ts";
import { clayWords, CLAYS_WORDS, ELSEWHERE, runError } from "./private-errors.ts";
import { shownSnapshot } from "./snapshot.ts";
import { sampleLines, testMoreCommand } from "./test-sample.ts";
import { rowlessCheck } from "./trigger-plan.ts";
import { withOtherClients } from "./workspace-owner.ts";

/**
 * What each check was confirmed by, and the words every view uses for it (ORCHID-782): Gate B, `gw show`, the board,
 * the maestro and the finished document. Counted from the play's files, so a play that reached Gate B under an older
 * Greenware reads the same.
 */

/**
 * What one verdict rests on. `file`, `copied`: rows of a CSV file, or copied from an earlier run, that nobody can show are
 * the client's own (row-source.ts). `assumed`: rows went through, but through a step where simulated Clay had to assume something.
 * `unread`: it passed, and what it rests on is missing or can't be read, so it is never read as confirmed.
 */
export type Proof = "records" | "file" | "copied" | "assumed" | "made_events" | "graph" | "step_test" | "unread" | "failed" | "unverified";

type Verdict = Verification["verdicts"][number];

export interface Confirmed {
  total: number;
  /** Assertion ids by what they rest on, cost caps left out. */
  by: Record<Proof, string[]>;
  realRecords: number;
  /** How many of them are in the saved audience the workflow runs on; missing when nobody can say. */
  fromSource?: number;
  /** An older Greenware counted the real records by Clay's label alone, so nothing checked who supplied them. */
  unchecked?: true;
  stopped?: NonNullable<Verification["stopped"]>;
  /** Test runs on this draft that Greenware couldn't read. */
  runsUnread: number;
  /** Checks that failed in an earlier test and that no real record has proven since, whatever else they rest on now (failed-checks.ts). */
  failedBefore?: string[];
  /** Checks of which an earlier result can't be read, and that no real record has proven since. */
  unreadBefore?: string[];
  /** Failed step tests that Verify says were meant to fail, for the person to check. */
  stopsToCheck?: number;
  /** What Verify wrote of the first check it couldn't confirm, for a report that names no step. */
  why?: { id: string; evidence: string };
}

/** What a report from before the engine wrote `confirmedBy` still says of its rows. */
interface OldRows {
  made: { has(id: string): boolean };
  /** Clay's label of each row, as the engine listed them for Verify. */
  origins: ReadonlyMap<string, string>;
  clay: Factory["config"]["clay"];
  report: Pick<Verification, "csvRows" | "runRows" | "suppliersRead">;
}

export function proofOf(verdict: Verdict, assertion: Pick<Assertion, "tool" | "kind"> | undefined, old: OldRows): Proof {
  if (verdict.status === "failed" || verdict.status === "unverified") return verdict.status;
  if (verdict.status === "step_tested") return "step_test";
  if (verdict.unread) return "unread";
  // What needs a person's reason comes before what doesn't.
  if (verdict.confirmedBy === "file" || verdict.confirmedBy === "copied") return verdict.confirmedBy;
  // "assumed" is said of real records. A pass on events Greenware made stays that, with the assumption under the check.
  if (verdict.assumptions?.length && verdict.confirmedBy !== "made_events") return "assumed";
  if (verdict.confirmedBy) return verdict.confirmedBy;
  // A report from before the engine wrote it down. Its contract says how the check could have passed, and where that
  // leaves two ways, it is read as the lesser one: a step test may cite rows that never confirmed it.
  if (!assertion) return "unread";
  const check = rowlessCheck(assertion);
  if (check) return check === "graph" ? "graph" : "step_test";
  // Once the suppliers were read, a row Clay calls csv that isn't in csvRows is a person's own.
  const from = (origin: string) => !old.report.suppliersRead && verdict.rowIds.some((id) => old.origins.get(id) === origin);
  if (old.report.csvRows || from("csv")) return "file";
  if (old.report.runRows || from("run")) return "copied";
  if (verdict.rowIds.some((id) => old.made.has(id))) return "made_events";
  // Nobody looked at what simulated Clay assumed in those rows' steps.
  return old.clay === "twin" || !verdict.rowIds.length ? "unread" : "records";
}

/** Null when there is no readable report, or it holds only cost caps. */
export function confirmedChecks(f: Factory, ref: PlayRef): Confirmed | null {
  const dir = playDir(f, ref);
  if (!existsSync(join(dir, "verification.json"))) return null;
  try {
    const report = readJson(join(dir, "verification.json"), Verification);
    const contract = existsSync(join(dir, "contract.json")) ? readJson(join(dir, "contract.json"), Contract) : null;
    const verdicts = contract ? withoutCostCaps(f, ref, report.verdicts) : report.verdicts;
    if (!verdicts.length) return null;
    const made = "deliverable" in ref && (ref as PlayState).deliverable === "workflow" ? madeEventRows(f, ref as PlayState) : new Map<string, unknown>();
    const origins = new Map(("attempts" in ref ? (ref as PlayState).attempts : []).filter((a) => a.stage === "verify").flatMap((a) => (a.testDataRows ?? []).map((r) => [r.id, r.origin] as const)));
    const by: Confirmed["by"] = { records: [], file: [], copied: [], assumed: [], made_events: [], graph: [], step_test: [], unread: [], failed: [], unverified: [] };
    for (const v of verdicts) by[proofOf(v, contract?.assertions.find((a) => a.id === v.id), { made, origins, clay: f.config.clay, report })].push(v.id);
    const open = verdicts.find((v) => v.status === "failed") ?? verdicts.find((v) => v.status === "unverified");
    const still = (of: typeof failedBefore) => ("attempts" in ref ? of(f, ref as PlayState).filter((id) => !by.failed.includes(id)) : []);
    const [before, unread] = [still(failedBefore), still(unreadBefore)];
    return {
      total: verdicts.length,
      by,
      realRecords: report.realRecordsTested,
      ...(report.fromSource !== undefined ? { fromSource: report.fromSource } : {}),
      runsUnread: report.runsUnread ?? 0,
      ...(report.realRecordsTested && !report.suppliersRead ? { unchecked: true as const } : {}),
      ...(report.stopped ? { stopped: report.stopped } : {}),
      ...(report.expectedStops?.length ? { stopsToCheck: report.expectedStops.length } : {}),
      ...(before.length ? { failedBefore: before } : {}),
      ...(unread.length ? { unreadBefore: unread } : {}),
      ...(open ? { why: { id: open.id, evidence: open.evidence } } : {}),
    };
  } catch {
    return null; // The views name an unreadable report themselves (gateBReport problems).
  }
}

const FILE = "on a file Greenware can't show is the client's own";
const COPIED = "on rows copied from earlier runs, which Greenware can't show are the client's own";

/** The passes that need a person's reason to publish, like an unverified check: nothing anybody can vouch for confirmed them. */
export const WEAK = ["step_test", "file", "copied", "unread"] as const satisfies readonly Proof[];
type Weakest = (typeof WEAK)[number];
export type Weak = Readonly<Record<Weakest, readonly string[]>>;

/** Those checks by name, in the words every place that asks for the reason uses; empty when there are none. */
export function weakWords(weak: Weak): string[] {
  const say = (ids: readonly string[], one: string, many: string) => (ids.length ? [`${ids.join(", ")} ${ids.length === 1 ? one : many}`] : []);
  return [
    ...say(weak.step_test, "is confirmed only by a step test on made-up inputs", "are confirmed only by step tests on made-up inputs"),
    ...say(weak.file, `passed only ${FILE}`, `passed only ${FILE}`),
    ...say(weak.copied, `passed only ${COPIED}`, `passed only ${COPIED}`),
    ...(weak.unread.length ? [`what ${weak.unread.join(", ")} ${weak.unread.length === 1 ? "rests" : "rest"} on couldn't be read`] : []),
  ];
}

/** The plan a `firstStepSent` belongs to. */
export const planHash = (f: Factory, ref: PlayRef): string => sha256([readFileSync(join(playDir(f, ref), "plan.md"), "utf8")]);

const checks = (n: number) => `${n} check${n === 1 ? "" : "s"}`;
const records = (n: number) => `${n} real record${n === 1 ? "" : "s"}`;

/** Passes on rows nobody can show are the client's: said in the first line even when it counts nothing else. */
const unshownCounts = (c: Confirmed): string[] => [
  ...(c.by.file.length ? [`${checks(c.by.file.length)} passed ${FILE}`] : []),
  ...(c.by.copied.length ? [`${checks(c.by.copied.length)} passed ${COPIED}`] : []),
];

/** The counts that aren't on real records, in one order everywhere. */
function otherCounts(c: Confirmed, unshown = true): string[] {
  const n = (proof: Proof, words: string) => (c.by[proof].length ? [`${c.by[proof].length} ${words}`] : []);
  return [
    ...(unshown ? [...n("file", `passed ${FILE}`), ...n("copied", `passed ${COPIED}`)] : []),
    ...n("assumed", "on real records but resting on something simulated Clay assumed"),
    ...n("made_events", "on events Greenware made"),
    ...n("step_test", "by step tests on made-up inputs"),
    ...n("graph", "by reading the workflow"),
    ...n("unread", "passed on something Greenware couldn't read"),
    ...n("unverified", "not confirmed"),
    ...n("failed", "failed"),
  ];
}

/** Gate B's first line. */
export function confirmedLine(c: Confirmed): string {
  const real = c.by.records.length;
  const unchecked = c.unchecked ? `; an older Greenware counted ${c.realRecords === 1 ? "that record" : "those records"} without checking who supplied ${c.realRecords === 1 ? "it" : "them"}` : "";
  if (!real) return `Nothing was confirmed on real records: 0 of ${checks(c.total)}, ${c.realRecords ? `though ${records(c.realRecords)} ${c.realRecords === 1 ? "was" : "were"} tested` : "and no real record was tested"}${unshownCounts(c).map((x) => `; ${x}`).join("")}${unchecked}.`;
  return `${[`${real} of ${checks(c.total)} ${real === 1 ? "was" : "were"} confirmed on real records`, ...otherCounts(c)].join(", ")}${unchecked}.`;
}

/** The counts alone, for a line that has no room for more: "0 of 10 checks confirmed on real records, 4 by step tests on made-up inputs, 6 not confirmed". */
export const confirmedCounts = (c: Confirmed): string => [`${c.by.records.length} of ${checks(c.total)} confirmed on real records`, ...otherCounts(c)].join(", ");

const cut = (s: string, max: number) => {
  const line = oneLine(s).replaceAll(" · ", ", ").replace(/[.\s]+$/, "");
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** What later runs did for rows that failed: passed the step, or finished without reaching it. Nothing to add when they did neither. */
const sinceThen = (failed: number, later = 0, notReached = 0, step = "that step"): string[] => {
  if (!later && !notReached) return [];
  if (!later) return [`In a later run ${notReached < failed ? `${notReached} of them` : failed === 1 ? "it" : "they"} didn't reach ${step}.`];
  if (later === failed) return [failed === 1 ? "It passed in a later run." : `All ${failed} of them passed in a later run.`];
  const open = failed - later;
  const missed = notReached ? `: in a later run ${notReached < open ? `${notReached} of those` : open === 1 ? "it" : "they"} didn't reach ${step}` : "";
  return [`${later} of them passed in a later run; ${open} ${open === 1 ? "has" : "have"} not passed since${missed}.`];
};

/** Every row that failed got through the step it failed at in a later run. */
const allPassedLater = (s: NonNullable<Confirmed["stopped"]>): boolean => (s.passedLater ?? 0) + (s.morePassedLater ?? 0) === (s.failed ?? s.rows) && (s.others?.passedLater ?? 0) === (s.others?.rows ?? 0);

/** What a line that git takes says of an error: its kind, its run, and what shows the rest of it. */
const errorNamed = (play: PlayRef, s: { errorKind?: string; runId?: string }): string => {
  const kind = s.errorKind && s.errorKind !== SOME_ERROR ? s.errorKind : null;
  const where = [kind, s.runId && `run ${s.runId}`].filter(Boolean).join(", ");
  return where && ` (${where}${s.errorKind && s.runId ? `: gw show ${refString(play)} has the whole error` : ""})`;
};

/** Where test rows stopped, cited by Verify or not, and how many runs nobody could read; null when every run on this draft went through. */
function stoppedLine(f: Factory, play: PlayState, c: Confirmed): string | null {
  const unread = c.runsUnread ? `Greenware couldn't read ${c.runsUnread} test run${c.runsUnread === 1 ? "" : "s"} on this draft, so it can't say how ${c.runsUnread === 1 ? "it" : "they"} ended.` : null;
  const s = c.stopped;
  if (!s) return unread;
  const rows = (n: number) => (s.kind ? `test row${n === 1 ? "" : "s"}` : `real record${n === 1 ? "" : "s"}`);
  const which = s.rows === s.of ? (s.of === 1 ? `the 1 ${rows(1)} that was run` : `all ${s.of} ${rows(s.of)} that were run`) : `${s.rows} of the ${s.of} ${rows(s.of)} that were run`;
  const more = (s.failed ?? s.rows) - s.rows;
  const step = s.step ? `"${oneLine(s.step)}"` : undefined;
  const parts = [
    `It stopped at ${step ?? "a step Clay didn't name"}${s.first ? ", the first step" : ""}: ${which} failed there${errorNamed(play, s)}.`,
    ...sinceThen(s.rows, s.passedLater, s.notReached, step),
    ...(more ? [`${more} more failed at other steps.`, ...sinceThen(more, s.morePassedLater)] : []),
    ...(s.others ? [`${s.others.rows} of the ${s.others.of} other test rows that were run failed too.`, ...sinceThen(s.others.rows, s.others.passedLater)] : []),
  ];
  const sent = s.first ? play.firstStepSent : undefined;
  if (sent && sent.step === s.step && sent.errorKind === s.errorKind && existsSync(join(playDir(f, play), "plan.md")) && sent.plan === planHash(f, play)) {
    parts.push(`Build was sent this failure once${sent.answer ? ` and changed nothing: ${cut(sent.answer, 200)}` : s.notReached ? ", and no record has got through it since" : ", and the step still fails"}.`);
  }
  return [...parts, ...(unread ? [unread] : [])].join(" ");
}

/**
 * What every screen that opens with Gate B's first line prints (ORCHID-782): the line, then, straight after it, the warning
 * that test rows failed or runs couldn't be read, when there is one, and what a person has to check. Empty without a readable report.
 */
export function confirmedOpening(f: Factory, play: PlayState, opts: { published?: boolean } = {}): string[] {
  const c = confirmedChecks(f, play);
  if (!c) return [];
  const again = opts.published ? "" : testAgain(play);
  const warnings = [stoppedLine(f, play, c), failedBeforeLine(c, again), unreadBeforeLine(c, again), untestedLine(f, play, c), ...stopsToCheck(f, play, opts), ...sampleLines(f, play, { real: c.realRecords, fromSource: c.fromSource }, c.by.unverified, opts)];
  return [confirmedLine(c), ...warnings.filter((x): x is string => x !== null)];
}

/** The command that tests such a check again. A function has no more tests on the same draft: its plan is sent back. */
const testAgain = (play: PlayState): string =>
  ` To test again: ${play.deliverable === "workflow" ? testMoreCommand(play, play.testSample?.stopped?.add) : `gw reject ${refString(play)} --gate B --comment '<what to test again>'`}`;

/** What failed earlier and is only unproven now. "Not confirmed" alone would read as never tested. */
const failedBeforeLine = ({ failedBefore: ids }: Confirmed, again: string): string | null =>
  ids ? `${ids.join(", ")} failed in an earlier test, and no test on real records has shown ${ids.length === 1 ? "it" : "them"} working since.${again}` : null;

/** What an earlier test found and nobody can read is never told as "nothing failed". */
const unreadBeforeLine = ({ unreadBefore: ids }: Confirmed, again: string): string | null =>
  ids ? `Greenware can't read what an earlier test found of ${ids.join(", ")}, so ${ids.length === 1 ? "it" : "any of them"} may have failed in it. No test on real records has shown ${ids.length === 1 ? "it" : "them"} working since.${again}` : null;

/** Why no test took a real record through this draft, or that Greenware couldn't tell; null when one did, or when a test was allowed. */
function untestedLine(f: Factory, play: PlayState, c: Confirmed): string | null {
  const u = play.untested;
  if (!u || c.realRecords || u.snapshotId !== shownSnapshot(f, play)?.snapshotId) return null;
  if (u.unread) return "Greenware couldn't read the draft in Clay after its tests, so it can't tell whether a step in it kept every test off the real records.";
  const sent = u.fixes.length && existsSync(join(playDir(f, play), "plan.md")) && play.untestedSent === planHash(f, play);
  return `Greenware runs no test through the whole draft, because ${u.steps.map((x) => cut(errorShown(x), 300)).join("; ")}.${sent ? " Build was sent this once, and it is still so." : ""}`;
}

/** What `confirmedInShort` says first when it is so. */
export const NOTHING = "nothing was confirmed on real records";
/** What an earlier test found, in a few words with the checks' names: beside a prompt it gets rows of its own, and is never cut. */
export const earlierInShort = (c: Confirmed): string[] => [
  ...(c.failedBefore ? [`${c.failedBefore.join(", ")} failed in an earlier test and ${c.failedBefore.length === 1 ? "isn't" : "aren't"} proven on real records since`] : []),
  ...(c.unreadBefore ? [`what an earlier test found of ${c.unreadBefore.join(", ")} can't be read`] : []),
];

/** The same warning, that nothing was confirmed on real records, and the checks nobody can vouch for, in the few words the popup has room for beside its prompt. */
export function confirmedInShort(c: Confirmed): string[] {
  const s = c.stopped;
  const failed = (n: number, of: number, what: string, later = 0) => {
    const since = later === n ? ", and passed in a later run" : later ? `, and ${n - later} ${n - later === 1 ? "has" : "have"} not passed since` : "";
    return `${n} of ${of} ${what}${of === 1 ? "" : "s"} failed in testing${since}`;
  };
  const weak = (proof: Weakest, words: string) => (c.by[proof].length ? [`${checks(c.by[proof].length)} ${words}`] : []);
  return [
    ...(c.by.records.length ? [] : [NOTHING]),
    ...(s ? [failed(s.failed ?? s.rows, s.of, s.kind ? "test row" : "real record", (s.passedLater ?? 0) + (s.morePassedLater ?? 0))] : []),
    ...(s?.others ? [failed(s.others.rows, s.others.of, "other test row", s.others.passedLater)] : []),
    ...(c.runsUnread ? [`${c.runsUnread} test run${c.runsUnread === 1 ? "" : "s"} couldn't be read`] : []),
    ...(c.stopsToCheck ? [`${c.stopsToCheck} failed step test${c.stopsToCheck === 1 ? "" : "s"} to check: does the plan ask for ${c.stopsToCheck === 1 ? "it" : "them"}?`] : []),
    ...weak("step_test", c.by.step_test.length === 1 ? "confirmed only by a step test" : "confirmed only by step tests"),
    ...weak("file", "passed only on a file nobody vouched for"),
    ...weak("copied", "passed only on rows copied from earlier runs"),
    ...weak("unread", "passed on something Greenware couldn't read"),
  ];
}

/** What approving starts, in a sentence; the go-live section below it has every value. */
function turnsOn(f: Factory, play: PlayState): string | null {
  if (buildsFunction(play.deliverable)) return "Publishing makes this function available to every workflow in the workspace.";
  if (play.deliverable !== "workflow") return null;
  const v = goLiveView(f, play, shownSnapshot(f, play));
  const triggers = v.triggers.map((t) => `${t.type}${t.audience ? ` on ${t.audience}` : ""}${t.schedule ? `, ${t.schedule}` : ""}`);
  const edits = v.edits.slice(0, 3).map((e) => cut(e, 160));
  if (!triggers.length && !edits.length) return null;
  const runs = firstRuns(f, play) ?? [];
  const off = runs.every((r) => r.starts === "hand" || r.starts === "later") ? publishStarts(runs) : null;
  if (off) return `${off.text}.${edits.length ? ` Publishing changes ${edits.join("; ")}${v.edits.length > 3 ? `, and ${v.edits.length - 3} more` : ""}.` : ""}`;
  const starts = triggers.length ? `Publishing turns on ${triggers.length === 1 ? "its trigger" : `its ${triggers.length} triggers`} (${triggers.join("; ")})` : "Publishing";
  return `${starts}${edits.length ? `${triggers.length ? " and" : ""} changes ${edits.join("; ")}${v.edits.length > 3 ? `, and ${v.edits.length - 3} more` : ""}` : ""}.`;
}

/** When nothing was confirmed on real records: what the checks do rest on. Null when Gate B's first line says all there is. */
export function otherwiseConfirmed(c: Confirmed): string | null {
  const others = otherCounts(c, false);
  // "0 of 10" already says that every check is unconfirmed.
  return c.by.records.length || !others.length || c.by.unverified.length === c.total ? null : `Of the ${c.total === 1 ? "1 check" : `${c.total} checks`}: ${others.join(", ")}.`;
}

/** Verify's report and the approved files, when it says that a step was meant to stop. */
function declaredStops(f: Factory, play: PlayState): { report: Verification; from: Approved } | null {
  const [report, contract] = [join(playDir(f, play), "verification.json"), join(playDir(f, play), "contract.json")];
  if (!existsSync(report)) return null;
  const read = readJson(report, Verification);
  if (!read.expectedStops?.length) return null;
  const names = new Map(Object.entries(shownSnapshot(f, play)?.draftNodes ?? {}).map(([id, n]) => [id, n.name]));
  return { report: read, from: approvedOf(f, play, existsSync(contract) ? readJson(contract, Contract) : { assertions: [] }, names) };
}

/** Each stop Verify says was meant, for the person to check. */
function stopsToCheck(f: Factory, play: PlayState, opts: { published?: boolean }): string[] {
  const stops = declaredStops(f, play);
  return stops ? expectedStopLines(stops.report, stops.from, opts) : [];
}

/** How a line starts that has the words themselves: only `gw show` prints it, and it is saved nowhere. */
const KEPT_HERE = "Kept on this computer, in no file git takes:";

/**
 * For `gw show` alone: what the steps the play's lines name stopped with, and what Clay said of a draft it refused, word
 * for word from the play's private file (private-errors.ts). On a computer without it, where it is.
 */
export function wholeErrors(f: Factory, play: PlayState): string[] {
  const report = join(playDir(f, play), "verification.json");
  let read: Verification | null = null;
  try {
    read = existsSync(report) ? readJson(report, Verification) : null;
  } catch {
    // The views name an unreadable report themselves.
  }
  const names = shownSnapshot(f, play)?.draftNodes ?? {};
  const stops = [
    ...(read?.stopped?.errorKind && read.stopped.runId ? [{ step: read.stopped.step || "A step Clay didn't name", run: read.stopped.runId, node: undefined as string | undefined }] : []),
    ...(read?.expectedStops ?? []).flatMap((x) => (x.errorKind ? [{ step: names[x.nodeId]?.name ?? x.nodeId, run: x.runId, node: x.nodeId as string | undefined }] : [])),
  ];
  const said = stops.map(({ step, run, node }) => {
    const error = runError(f, play, run, node);
    return error === null
      ? `The whole error of "${oneLine(step)}" in run ${run} is ${ELSEWHERE}; gw clay workflows runs get ${run} --nodes reads it from Clay.`
      : `${KEPT_HERE} "${oneLine(step)}" stopped in run ${run} with: ${oneLine(error)}`;
  });
  const refused = play.publishRefused || play.refusalWaits || (play.statusMessage ?? "").includes(CLAYS_WORDS);
  if (!refused) return said;
  const words = clayWords(f, play);
  return [...said, ...(words.length ? words.map((x) => `${KEPT_HERE} Clay said of the draft: ${oneLine(x)}`) : [`What Clay said of the draft is on the computer that asked it; gw clay workflows graph validate ${shownSnapshot(f, play)?.workflowId ?? "<workflow>"} asks it again.`])];
}

/** The plan's text those stops are checked against, if it is at most `most` lines (stopReview). */
export function stopTexts(f: Factory, play: PlayState, most: number): StopLine[] {
  const stops = confirmedChecks(f, play) ? declaredStops(f, play) : null;
  return stops ? stopReview(stops.report, stops.from, most) : [];
}

/** Gate B's opening in full: `confirmedOpening`, then, when nothing was confirmed on real records, what else was, why nothing was, and what publishing turns on. */
export function confirmedLines(f: Factory, play: PlayState, opts: { published?: boolean } = {}): string[] {
  const c = confirmedChecks(f, play);
  if (!c) return [];
  const opening = confirmedOpening(f, play, opts);
  if (c.by.records.length) return opening;
  const rest = otherwiseConfirmed(c);
  const why = (!c.stopped || allPassedLater(c.stopped)) && !untestedLine(f, play, c) && c.why ? `Verify says of ${c.why.id}: ${cut(c.why.evidence, 200)}.` : null;
  return [...opening, rest, why, opts.published ? null : turnsOn(f, play)].filter((x): x is string => x !== null);
}

/**
 * A play's status message with Gate B's opening in it. One that reached Gate B under an older Greenware kept a message
 * without it, or without its warning, so a view shows it from the play's files.
 */
export function messageNow(f: Factory, play: PlayState): string | undefined {
  let message = play.statusMessage && withOtherClients(f, play.client, play.statusMessage);
  if (play.stage !== "gate_b" || play.status !== "gate") return message;
  const opening = confirmedOpening(f, play);
  if (!opening.length || opening.every((l) => message?.includes(l))) return message;
  // One an earlier Greenware kept may repeat what the step said.
  message = message?.split(" · ").filter((x, i) => i === 0 || !/^(?:It stopped at |To check: )/.test(x)).join(" · ");
  if (message?.includes(opening[0]!)) return message.replace(opening[0]!, () => opening.join(" · "));
  return `Gate B: ${[...confirmedLines(f, play), (message ?? "").replace(/^Gate B: /, "")].filter(Boolean).join(" · ")}`;
}

/** The play as a view shows it: its status message is `messageNow`'s. */
export const playNow = (f: Factory, play: PlayState): PlayState => {
  const statusMessage = messageNow(f, play);
  return statusMessage === play.statusMessage ? play : { ...play, statusMessage };
};

const OPEN = "<!-- greenware:confirmed -->";
const CLOSE = "<!-- /greenware:confirmed -->";
const SECTION = new RegExp(`\\n*${OPEN}[\\s\\S]*?${CLOSE}\\n*`, "g");

/** Put what was confirmed at the top of the finished README, under its title, in the engine's words whatever the agent wrote. */
export function noteConfirmed(f: Factory, play: PlayState): void {
  const file = join(playDir(f, play), "deliverables", "README.md");
  const lines = confirmedLines(f, play, { published: true });
  if (!lines.length || !existsSync(file)) return;
  const was = readFileSync(file, "utf8").replace(SECTION, "\n\n");
  const title = /^#\s[^\n]*\n/.exec(was)?.[0] ?? "";
  writeAtomic(file, `${title}\n${OPEN}\n## What was confirmed\n\n**${lines[0]}**${lines.slice(1).map((l) => `\n\n${l}`).join("")}\n${CLOSE}\n\n${was.slice(title.length).replace(/^\n+/, "")}`);
}
