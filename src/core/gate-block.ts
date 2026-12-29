import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { auditProblem, auditProblemLine } from "./audited.ts";
import { gateReplan } from "./gate-replan.ts";
import { confirmedInShort, confirmedOpening, earlierInShort, NOTHING, otherwiseConfirmed, type Proof, stopTexts, WEAK } from "./confirmed.ts";
import { costCaps, creditEstimate, creditLines, draftEstimate, measuredCredits, measuredLine, othersLine, planEstimate, planVolume, spentLine } from "./credits.ts";
import { type CutCount, cutLine, loadCounts, readCutCounts, utc } from "./cuts.ts";
import { decidedSinceLines, decidedSincePlan, otherSinceLines, sincePlanLines } from "./decided.ts";
import { type Consent, consentsAtA, consentsAtB } from "./consents.ts";
import { settledReuse } from "./declarations.ts";
import { functionsIn } from "./draft-reach.ts";
import { holdoutsDecisionLine } from "./decisions.ts";
import { keptDraftLines, keptDraftShort } from "./kept-draft.ts";
import { engineSignalLines } from "./engine-signals.ts";
import { type Factory, loadClient } from "./factory.ts";
import { type GateAList, gateAList } from "./gate-asks.ts";
import { optionLabel } from "./gate-decisions.ts";
import { builtSteps, type DraftSteps, draftStepLines, staysOffLines, stepLine } from "./gate-steps.ts";
import { acceptanceIds, acceptanceWhy, holdoutsCoveredByDecision, listedAfterGateA, loadApproval, openDecisions, ownNumbers, pendingRulings, type OpenDecision, notCheckedLine, wasReviewed } from "./gates.ts";
import { GOLIVE_FILE, goLiveEdits, type GoLiveView, goLiveLines, goLiveTriggers, loadGoLive, signedTriggerNames, triggerAudience } from "./golive.ts";
import { type GoLiveChange, goLiveChange } from "./golive-changes.ts";
import { rowAudienceIds } from "./audience-recipes.ts";
import { profileLine } from "./icp.ts";
import { compareNumbers, type Edited, type Numbers, readings, saidNumbers, settingOf, wordOf } from "./numbers.ts";
import { overlapLines } from "./overlap.ts";
import { MOST_PLAN_LINES, type StopLine } from "./expected-stops.ts";
import { exportCommands, resultsLine } from "./gate-b-ways.ts";
import { creditLimit } from "./meter.ts";
import { ackableTodos, type GateBRefusal, gateBRefusal, type OwedTodo, owedLines, owedTodos } from "./owed.ts";
import { readyFlag } from "./ready-reason.ts";
import { buildsFunction, pipelineFor } from "./pipeline.ts";
import { NAMES_NO_RISK, planRisks } from "./plan-risks.ts";
import { ledgerNotes } from "./ledger-notes.ts";
import { type LiveAudience, recordedAudiences } from "./live-audience.ts";
import { namedLines, recordedLiveItself, recordedLiveSiblings } from "./live-workflows.ts";
import { nodeKind, parsePlanNodeTable, planRows, stepKey } from "./plan-graph.ts";
import { audienceText, heldAudienceLines, planAudiencesSinceGateA } from "./plan-audiences.ts";
import { type BuiltStep, type BuiltSteps, byDeclaration, matchSteps, type PlannedStep, plannedSteps, reasonsIn, type StepMatch, weightOf } from "./plan-match.ts";
import { planSends, type PlanSends, type PlanStep } from "./plan-sends.ts";
import { playDir, refString, type Reading } from "./play.ts";
import { companiesGivenLine, leftOwnerLines, nothingHandedOff, ownerFieldMovedLine, ownersFromLine, ownerUnseenLine, repsGateLines, trustsListLine, whoGotRows } from "./play-reps.ts";
import { acceptedDefaults, assumedAnswers, assumedBy, changeAssumed, loadQuestions } from "./questions.ts";
import { standingAnswers, standingFor, standingSaid } from "./standing-answers.ts";
import { readinessWarning } from "./readiness.ts";
import { currentReading } from "./reading.ts";
import { oneLine, visible } from "./reasons.ts";
import { loadRequirements, type RequirementsFile } from "./requirements.ts";
import {
  audienceMapAtGate, type MapAtGate,
  answerLines, csvRowsLine, cut, fieldMeaningLines, type GateACreates, gateACreates, type GateBAssertion, type GateBReport, gateBReport, laterLines, ownRowsLine, plainLine, queryLines, replannedLines, repsChangedLines,
  type ReviewLine, runRowsLine, signalEventLines, todoText, unusedSuppressionLines,
  optOutListLines, optOutRecordLines,
} from "./review.ts";
import { savedListLines, undecidedAtB } from "./saved-lists.ts";
import { ApprovedCosts, type PlayState } from "./schemas.ts";
import { declaredSends, sendLines } from "./send-to.ts";
import { loadPrereqs, loadSetup, personTodos } from "./setup.ts";
import { readSnapshot, shownSnapshot, signedSnapshot } from "./snapshot.ts";
import { catalogNames, declaredWriteSwitches, primitiveNodes } from "./standard-constraints.ts";
import { TRIGGER_TYPES } from "../clay/triggers.ts";
import { againstLimit, type Cost, costOf, creditWords, recordCost, type Runs, runsAMonth, runsAStart, usable, type Volume } from "./live-cost.ts";
import { runCost } from "./run-cost.ts";
import { ADVISED } from "./advice.ts";
import { type FirstRun, firstRun, firstRuns, publishStarts, runFor, turnsOnTrigger } from "./first-run.ts";
import { type BuiltStart, builtPace, HOURS, matchStarts, often, onSchedule, plannedPace, type PlannedStart, plannedStarts, type StartMatch, type StartPair } from "./trigger-match.ts";
import { audienceTable, section as planSection } from "./validate.ts";
import { conversionLines } from "./workbook.ts";

/**
 * What a person decides on at a gate (ORCHID-784): one block, in one order, that `gw show`, the popup, the board, the
 * play's pane and `--json` all render. None of them writes gate text of its own.
 *
 * The first sections are what decides it, whole. `details` holds the rest: how the engine knows, names, ids and
 * settings. Nothing that warns, and nothing an approval says yes to, is only in the details or only counted.
 *
 * gateFacts reads the play. buildGateBlock is pure: facts in, block out. Plans, client files and Clay write much of the
 * text, so each item becomes one clean line, and only this file decides where it stands.
 *
 * To add a line: put what it says in GateAFacts or GateBFacts, read it in gateFacts, and draw it in one section of
 * blockA or blockB. The screens get it from there. `warn` is for what sets a play apart, not for what is true of
 * every play; a line that must keep its own indentation has `lead`. A figure in credits comes from liveCosts only.
 *
 * Whether a line is marked goes by what is declared or built: a step's type, its action, a status, a number. A name, a
 * sentence or a reason may add a mark and never takes one away. What Greenware can't tell is a marked line that says so.
 */

/** `bad` and `warn` are for what sets this play apart. What is true of every play is `info`, or the marks stop meaning anything. */
export type Severity = "bad" | "warn" | "good" | "info" | "dim";

export interface BlockLine {
  text: string;
  severity: Severity;
  /** Under the line above it. */
  indent?: number;
  /** Nothing to warn of, and an agent still says it before it asks for a yes: what a yes covers unasked, what the draft leaves out. */
  say?: true;
  /** So many of its first characters are a line number and an indentation of the plan's: kept as they are, and what a view wraps starts under them. */
  lead?: number;
  /** The same for one row beside a prompt, what counts first, because a narrow screen cuts its end. */
  short?: string;
}

export type SectionId =
  | "first" | "does" | "workbook" | "acts" | "who" | "cost" | "risks" | "answer" | "verdict" | "rest" | "more"
  | "creates" | "signals" | "steps" | "answers" | "done" | "declarations" | "assumptions" | "counts" | "rulings" | "checks" | "live" | "graph" | "said" | "golive" | "words" | "record" | "others" | "idea" | "fields" | "expected";

export interface GateSection {
  id: SectionId;
  title: string;
  /** The heaviest of its lines. */
  severity: Severity;
  lines: BlockLine[];
}

export interface GateBlock {
  gate: "A" | "B";
  title: string;
  /** Which Clay this reaches, and which workspace. */
  where: BlockLine;
  sections: GateSection[];
  details: GateSection[];
  /** What a yes does, short enough to stand beside a prompt, its weight first. */
  yes?: string;
  /** Before all of them: why this can't be approved yet, whatever is typed. It has a row of its own. */
  besideFirst?: string;
  /** What must still be on screen beside a prompt, each a few words: what is newer than the plan, then the test runs that failed. The sections have it whole. */
  beside?: string[];
  /** The same, but never cut to the row: checks that failed earlier and that nothing has proven since. */
  besideWhole?: string[];
  /** The same for people who may be contacted and shouldn't be. Each has a row of its own, so nothing else cuts it off. */
  notLeftOut?: string[];
}

const HEAVY: Severity[] = ["bad", "warn", "good", "info", "dim"];
const line = (text: string, severity: Severity = "info", indent = 0): BlockLine => ({ text, severity, ...(indent ? { indent } : {}) });
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const number = (n: number) => n.toLocaleString("en-US");
const stop = (s: string) => s.replace(/[.\s]+$/, "");
/** Somebody's words inside quotes of ours: none of their own can end them. */
const words = (s: string) => `"${stop(oneLine(s)).replace(/["\u201c\u201d\u201e\u201f\u2033\uff02]/g, "'")}"`;
const quoted = (names: readonly string[]) => names.map((x) => `"${x}"`).join(", ");

/** Steps can share a name: each name once, with how many go by it. */
const quotedOnce = (names: readonly string[]) => [...new Set(names)].map((x) => { const n = names.filter((y) => y === x).length; return `"${x}"${n > 1 ? ` (${n} steps)` : ""}`; }).join(", ");

/** One line, cleaned: nothing in it can start a line, a heading or a section of its own. */
function clean(l: BlockLine): BlockLine {
  return { ...l, text: l.lead ? `${visible(l.text.slice(0, l.lead))}${plainLine(l.text.slice(l.lead)).trim()}` : plainLine(l.text).trim(), ...(l.short ? { short: plainLine(l.short).trim() } : {}) };
}

function section(id: SectionId, title: string, lines: readonly BlockLine[]): GateSection[] {
  const kept = lines.map(clean).filter((l) => l.text);
  return kept.length ? [{ id, title, severity: HEAVY.find((s) => kept.some((l) => l.severity === s))!, lines: kept }] : [];
}

/** The lines another part of the engine words, which show their depth by their spaces. */
const taken = (lines: readonly { text: string; tone?: ReviewLine["tone"] }[], base = 0): BlockLine[] =>
  lines.map((l) => line(l.text, l.tone === "heading" || !l.tone ? "info" : l.tone, Math.max(0, base + Math.floor(/^ */.exec(l.text)![0].length / 2))));

/** The lines a person must not miss, above the neutral ones. A line keeps what is indented under it. */
function loudFirst(lines: readonly BlockLine[]): BlockLine[] {
  const groups: BlockLine[][] = [];
  for (const l of lines) {
    if (l.indent && groups.length) groups.at(-1)!.push(l);
    else groups.push([l]);
  }
  const loud = (g: BlockLine[]) => g.some((l) => l.severity === "bad" || l.severity === "warn");
  return [...groups.filter(loud), ...groups.filter((g) => !loud(g))].flat();
}

/** What a person typed is shown above what was made of it, or a part that got lost can't be noticed. */
const IDEA = 400;
function asked(x: { ref: string; idea?: string }): BlockLine[] {
  const idea = [...oneLine(x.idea ?? "")];
  if (!idea.length) return [];
  return [line(idea.length <= IDEA ? `You asked for: "${idea.join("")}"` : `You asked for: "${idea.slice(0, IDEA).join("").trimEnd()} …" (the rest: gw show ${x.ref} --details)`)];
}
const wholeIdea = (x: { idea?: string }): GateSection[] => ([...oneLine(x.idea ?? "")].length > IDEA ? section("idea", "What you asked for, whole", [line(x.idea!)]) : []);
const firstReading = (r: Reading | null | undefined): GateSection[] =>
  (r ? section("idea", "How Greenware first read your idea, before the plan", [line(r.job), line(`Starts: ${stop(r.trigger)}. Results: ${r.destinations.join("; ")}`)]) : []);

/** Which part of the record is missing or damaged, and what can't be shown without it. */
const unshown = (x: { missing?: string[] }): BlockLine[] => (x.missing ?? []).map((l) => line(l, "warn"));

const besides = (short: readonly string[] = [], notLeftOut: readonly string[] = []): Pick<GateBlock, "beside" | "notLeftOut"> => ({ ...(short.length ? { beside: short.map(plainLine) } : {}), ...(notLeftOut.length ? { notLeftOut: notLeftOut.map(plainLine) } : {}) });
/** Whom a person agreed to leave out and is no longer comes before anything but a ledger that isn't whole. The rest stands with what could go wrong. */
const lostFirst = (x: { notLeftOut?: ReviewLine[] }): BlockLine[] => taken((x.notLeftOut ?? []).filter((l) => l.tone === "bad"));
const lostRest = (x: { notLeftOut?: ReviewLine[] }): BlockLine[] => taken((x.notLeftOut ?? []).filter((l) => l.tone !== "bad"));

/** Who gets what each step sends, as send-to.ts words it. Its heading goes when every step is one that nobody gets anything from. */
const whoGets = (lines: readonly ReviewLine[] = []): BlockLine[] => (lines.slice(1).every((l) => /→ nobody(?:: the plan says|, says the plan$)/.test(l.text)) ? taken(lines.slice(1), -1) : taken(lines));

const warns = (l: ReviewLine) => l.tone === "warn" || l.tone === "bad";
const said = (l: BlockLine): BlockLine => ({ ...l, say: true });

/** Points at everything that is only in the details, so nothing is there without a word here. */
const more = (ref: string, details: GateSection[]): GateSection[] =>
  (ref && details.length ? section("more", "MORE", [line(`Only in the details: ${[...new Set(details.map((d) => stop(d.title).replace(/^(?=[A-Z][a-z])./, (c) => c.toLowerCase())))].join("; ")}. To read them: gw show ${ref} --details`, "dim")]) : []);

// ---------------------------------------------------------------------------------------------------------------------
// Gate A

export interface Guess { key: string; need: string; taken: string; decides: string[] }

export interface GateAFacts {
  gate: "A";
  ref: string;
  where: { simulated: boolean; workspace: string | null; name?: string; confirmed: boolean };
  /** That part of the record of what was spent can't be read. */
  ledger?: string[];
  /** The client's other plays that are unfinished or live, and what each has in common with this one (overlap.ts). */
  others?: ReviewLine[];
  /** What moved under the play since its plan or its last gate, one line each with its own tone: first of what could go wrong. */
  moved?: ReviewLine[];
  /** The same in a few words, for beside a prompt. */
  movedShort?: string[];
  /** What the client's audience map says of whom the plan leaves out (ORCHID-746), one line each with its own tone: a red one is among the first lines at both gates. */
  notLeftOut?: ReviewLine[];
  /** The same in a few words, each with a row of its own beside a prompt. */
  notLeftOutShort?: string[];
  /** Records that are missing or damaged, and what can't be shown for it. */
  missing?: string[];
  idea: string;
  /** Decompose's first reading of the idea. The plan may do something else. */
  reading: Reading | null;
  /** What starts the plan, and its steps, as plan.md and prereqs.json declare them. Null when the play has no plan of steps. */
  plan?: PlanShape | null;
  workflow: boolean;
  /** What a segment, a search, a function or a routine does once approved, in the engine's words. */
  runs: string | null;
  sends: PlanSends | null;
  /** Who gets what each step sends or writes, by the plan's own table (send-to.ts). */
  gets?: ReviewLine[];
  /** Which saved opt-out lists it applies or only checks, and what the tests showed of them. */
  outs?: ReviewLine[];
  /** What becomes of the client's saved opt-out lists (saved-lists.ts): the ones it has a step for, leaves out or can't use. */
  lists?: ReviewLine[];
  /** Which opt-out field or list it reads, and that a second record with the same email isn't confirmed (opt-out-records.ts). */
  records?: ReviewLine[];
  /** Published plays that the idea names, which keep running (live-workflows.ts). */
  keeps?: string[];
  counts: CutCount[];
  /** When Clay gave them: a play can wait at the gate for days. */
  countedAt?: string;
  cost: { perRun: number; perMonth: number; volume: number | null; cap: number | null; signals: string[] } | { perRun: null; volume: number | null; cap: number | null; signals: string[] };
  privateFields: string[];
  goLive: GoLiveChanges;
  /** What the plan does with the columns of the workbook it rebuilds (workbook.ts): each it drops or leaves to a person by name. */
  workbook?: ReviewLine[];
  /** Parts of the spec and the plan, as written. */
  words: { title: string; lines: string[] }[];
  guesses: Guess[];
  /** Inferred from what Research found, not confirmed. */
  inferred: Guess[];
  /** The client's standing answers in force, each with the questions of this play that are about it. */
  standing?: { said: string; by: { id: string; answer: string; by: string; /** A default was taken over it. */ over?: true }[] }[];
  assumed: { id: string; question: string; answer: string; by: string; /** They took this default themselves. */ accepted?: true }[];
  changeAssumed: string | null;
  list: GateAList | { problem: string };
  decisions: OpenDecision[];
  /** needs-ruling.md, when its options aren't the plan's data. */
  rulings: string | null;
  ownNumbers: string | null;
  /** `find`: which value of the workflow it is, and where a person finds it. */
  owed: (OwedTodo & { find?: string })[];
  groups: {
    lead: ReviewLine[]; suppression: ReviewLine[]; replanned: ReviewLine[]; risks: string[]; reps: ReviewLine[]; /** Which field says who owns a record, and why that one. */ ownersFrom?: string | null; queries: ReviewLine[]; holdouts: string | null; meanings: ReviewLine[];
    /** How the play stands to the client's approved profile, and what wasn't compared. */
    profile: { text: string; warn: boolean } | null;
    answers: ReturnType<typeof answerLines>; creates: GateACreates; signalEvents: ReviewLine[]; notOnboarded: string | null; unreadable: string | null;
  };
}

export interface PlanShape { starts: string[]; steps: string[] }

/** What golive.md changes after Gate B. `problem`: it can't be read as edits. */
export interface GoLiveChanges { changes: GoLiveChange[]; problem: string | null; /** There is no golive.md. `gone`: an earlier review of this play had it. */ missing?: "gone" | "none" }

const OPT_OUT = /\bopt(?:ed)?[ -]?outs?\b|\bunsubscrib|\bdo[ -]not[ -](?:contact|e-?mail|call)\b|\bdnc\b|\bconsent\b|\bsuppress|\bexclud|\bleave (?:\w+ )?out\b|\bblock ?lists?\b/i;
const MONEY = /\bcredits?\b|\bcosts?\b|\bpric(?:e|es|ing)\b|\bbudget|\bspend|\bpaid\b|\brevenue\b|\bdeal (?:size|amount)\b|\barr\b|[$€£]/i;
const WHO = /\bwho\b|\bpeople\b|\bcontacts?\b|\bpersonas?\b|\btitles?\b|\bbuyers?\b|\bcompan(?:y|ies)\b|\baccounts?\b|\bcustomers?\b|\baudiences?\b|\bsegments?\b|\bregions?\b|\bcountr(?:y|ies)\b|\bicp\b|\bpartners?\b|\bcompetitors?\b|\bowners?\b|\breps?\b/i;
const PRIVATE = /\b(?:mobile|cell ?phone|personal|home (?:address|city|phone)|street|birth|age|gender|salary|passport|ssn|health|religio\w*|ethnic\w*|nationality)\b/i;

/** Opt-outs first, then money, then who is contacted. */
const weight = (g: Guess): number => {
  const text = `${g.key.replace(/[._-]/g, " ")} ${g.need} ${g.taken}`;
  return OPT_OUT.test(text) ? 0 : WHO.test(text) ? 1 : MONEY.test(text) ? 2 : 3;
};

/** The least and the most a plan expects: "~40 seeds", "1,200-1,500", "0 → grows". Null when it gives no number. */
export function expectedRange(text: string): [number, number] | null {
  const found = [...text.replace(/(\d),(?=\d{3}\b)/g, "$1").matchAll(/(\d+(?:\.\d+)?)\s*(k|m)?\b/gi)].map((m) => Number(m[1]) * ({ k: 1000, m: 1_000_000 }[m[2]?.toLowerCase() ?? ""] ?? 1));
  if (!found.length) return null;
  return /^\D*\d[\d.,]*\s*[km]?\s*(?:-|–|to)\s*~?\d/i.test(text) ? [Math.min(found[0]!, found[1]!), Math.max(found[0]!, found[1]!)] : [found[0]!, found[0]!];
}

/** Far more than the plan expected, twice or more and by more than a handful, or nobody at all where it expected somebody. Fewer is no danger. */
function far(n: number, expected: string): boolean {
  const want = expectedRange(expected);
  if (!want || !want[1]) return false;
  return !n || (n >= want[1] * 2 && n - want[1] >= 5);
}
const offBy = (c: CutCount) => c.dsl !== null && far(c.dsl, c.expected);

const troubled = (c: CutCount) => !!c.error || !!c.missing || (c.origin === "new" && c.dsl !== c.ast);
const countLine = (c: CutCount, at?: string): BlockLine =>
  troubled(c) ? line(cutLine(c), "warn")
  : line(`Clay has ${plural(c.dsl ?? 0, "record").replace(/^\d+/, number(c.dsl ?? 0))} in ${c.name} (${c.role})${at ? `, counted ${at}` : ""}${c.expected ? `; the plan expected ${c.expected}` : ""}`, offBy(c) ? "warn" : "info");

function whereLine(w: GateAFacts["where"]): BlockLine {
  const named = w.workspace ? `workspace ${w.workspace}${w.name ? ` ("${w.name}")` : ""}${w.confirmed ? "" : ", not confirmed by a person"}` : "no workspace pinned";
  return clean(line(w.simulated ? `Simulated Clay: nothing reaches a real workspace (${named})` : `Live Clay: writes reach the client's real workspace (${named})`, w.simulated ? (w.workspace ? "dim" : "warn") : w.workspace && w.confirmed ? "info" : "warn"));
}

/** What makes a recommendation clash with a step: the step names another option, and not the recommended one. Only for ids of two words or more, or anything would match. */
function clashes(decisions: readonly OpenDecision[], steps: readonly PlanStep[]): BlockLine[] {
  const parts = (id: string) => id.toLowerCase().split(/[-_.]+/).filter((x) => x.length > 2);
  const has = (text: string, word: string) => new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(text);
  return decisions.flatMap((d) => {
    const pick = d.options?.find((o) => o.recommended);
    if (!pick?.id) return [];
    const own = parts(pick.id);
    return (d.options ?? []).filter((o) => o !== pick && o.id && parts(o.id).length > 1).flatMap((o) => {
      const theirs = parts(o.id!);
      const only = own.filter((x) => !theirs.includes(x));
      const step = only.length && theirs.some((x) => !own.includes(x)) ? steps.find((s) => theirs.every((x) => has(s.whole, x)) && !only.some((x) => has(s.whole, x))) : undefined;
      return step ? [line(`Question ${d.name} recommends ${pick.id}, but step ${step.n} of the plan is written for ${o.id}: ${step.says}`, "warn")] : [];
    });
  });
}

/**
 * What the plan does once live. What names somebody or somewhere it reaches comes first, one mark each. The steps the
 * plan just leaves open are true of most plans, so they are one line, and it stands last (`open`).
 */
function actsAtA(s: PlanSends): { title: string; lines: BlockLine[]; open: BlockLine[] } {
  const loud = s.unknown.filter((x) => x.loud);
  const quiet = s.unknown.filter((x) => !x.loud);
  return {
    title: s.outside.length ? "ONCE LIVE, IT ACTS OUTSIDE CLAY (the plan's words)" : "ONCE LIVE",
    lines: [
      ...(s.nothing ? [line("The plan says nothing leaves Clay: it declares every step as one that stays inside. Gate B shows what was really built")] : []),
      ...s.outside.map((x) => line(x.says, "warn")),
      ...loud.map((x) => line(`Step ${x.n} may send or write outside Clay: ${stop(x.says)}. It ${x.why}`, "warn")),
      ...s.disagree.map((x) => line(x, "warn")),
      ...s.reps.map((x) => line(`Reaches your own team: ${x.says}`)),
      ...(s.audiences.length ? [line(`Writes to Clay's own Audiences: ${plural(s.audiences.length, "step")} (${s.audiences.map((x) => x.n).join(", ")})`)] : []),
    ],
    open: quiet.length ? [line(`The plan doesn't say whether ${quiet.length === 1 ? "this sends or writes" : "these send or write"} outside Clay: ${quiet.length === 1 ? "step" : "steps"} ${quiet.map((x) => x.n).join(", ")}`, "warn"), ...quiet.map((x) => said(line(`Step ${x.n}: ${stop(shortly(x.says))}`, "info", 1)))] : [],
  };
}

/** The plan's one schedule: its hours, that they can't be read, or `null` for a plan that starts another way. */
function planPace(starts: readonly string[]): number | "unclear" | null {
  const timed = starts.filter((t) => /\w*scheduled\b/.test(t));
  const pace = timed.length === 1 ? plannedPace(timed[0]!) : "unclear";
  return !timed.length ? null : pace ?? "unclear";
}
/** The same three costs as Gate B's, by the plan. What it doesn't say isn't known yet, and says so. */
function costAtA(c: GateAFacts["cost"], live: BlockLine[], starts: readonly string[] | null): BlockLine[] {
  const lines: BlockLine[] = [];
  const workflow = c.cap !== null && starts !== null;
  const pace = workflow ? planPace(starts) : null;
  const runs = [...new Set((workflow ? plannedTypes(starts) : []).flatMap((t) => runFor(t) ?? []))].join("; ");
  if (c.cap !== null) lines.push(line(`Testing, once: up to ${number(c.cap)} metered credits for all of this play's tests. Tests try one row first; the last run can go over, by more if rows run together`));
  if (workflow && pace !== null) {
    lines.push(line(c.perRun === null ? "One scheduled pass: not known yet. Verify measures what one record costs"
      : typeof pace === "number" ? `One scheduled pass: about ${number(Math.round(c.perMonth / (HOURS.month / pace)))} credits: the plan's ${number(c.perMonth)} a month, ${often(pace)}`
      : `One scheduled pass: not known yet, because Greenware can't read how often in the plan's words`));
  } else if (workflow && runs) lines.push(line("No scheduled pass: something else starts each run"));
  const what = runs ? `. A run: ${runs}` : "";
  if (c.perRun !== null) {
    const product = c.volume === null ? null : c.perRun * c.volume;
    lines.push(line(`${workflow ? MONTH : ""}${workflow ? "about" : "About"} ${number(c.perMonth)} credits a month and ${number(c.perRun)} a run, by the plan. An estimate: Greenware won't stop the play if it costs more${what}`));
    if (product !== null && Math.abs(product - c.perMonth) > Math.max(product, c.perMonth) * 0.2) lines.push(line(`The plan says ${number(c.perMonth)} credits a month, but ${number(c.perRun)} a run × ${number(Math.round(c.volume!))} runs is ${number(Math.round(product))}`, "warn"));
  } else if (c.cap !== null) lines.push(line(`${MONTH}not known yet${c.volume === null ? "" : `. The plan counts on ${number(Math.round(c.volume))} runs a month`}${what}`));
  return [...lines, ...live, ...c.signals.map((x) => line(x, "warn"))];
}

/** The triggers a plan's own words name, by type. */
const plannedTypes = (starts: readonly string[]) => TRIGGER_TYPES.filter((t) => starts.some((s) => new RegExp(`(?<![\\w-])${t}(?![\\w-])`).test(s)));
/** Without the file nothing says what changes, and Publish applies no edit: that is not the same as a plan that says so. `on`: publishing still turns a trigger on, which is no setting and can start runs that cost credits. */
const noGoLive = (missing: "gone" | "none", on: boolean): BlockLine => missing === "gone"
  ? line(`${GOLIVE_FILE} is gone: an earlier review of this play had it. Unless the plan was written again without it, this can't show what was to change at go-live, and Publish would change no settings${on ? "; it would still turn the trigger on" : ""}`, "warn")
  : line(`There is no ${GOLIVE_FILE}, the file that says what changes at go-live, so Publish changes no settings${on ? "; it still turns the trigger on" : ""}. A plan that changes nothing may leave it out. If this plan had one, it is gone`);

/**
 * What Publish changes after Gate B, each by itself, what can't be taken back first. No draft exists yet, so it goes by
 * the plan: once live, whatever a changed setting lets out of Clay stays out.
 */
function changesAtA({ changes, problem, missing }: GoLiveChanges, sends: PlanSends | null, starts: readonly string[]): BlockLine[] {
  if (problem) return [line(`What changes at go-live can't be read: ${problem}`, "bad")];
  if (missing) return sends ? [noGoLive(missing, turnsOnTrigger(plannedTypes(starts).map((t) => firstRun(t, null, new Date()).starts)))] : [];
  const door = (c: GoLiveChange): [number, BlockLine] => {
    if (c.call) return [0, line(`Can't be undone: ${c.says}. It changes what the step calls, which no test shows`, "warn", 1)];
    if (sends?.outside.length) return [0, line(`Can't be undone: ${c.says}. What it lets out stays out`, "warn", 1)];
    if (!sends?.nothing && !(sends && !sends.unknown.length && !sends.disagree.length)) return [1, line(`Greenware can't tell whether this can be undone: ${c.says}. What a step sends stays out, and the plan leaves open what some do`, "warn", 1)];
    return [2, line(`${sends.byWord ? "Can be set back, if the plan is right about who gets what" : "Can be set back"}: ${c.says}${sends.reps.length ? ". Tasks your team already got stay" : ""}`, "info", 1)];
  };
  if (!changes.length) return sends ? [line("Nothing changes at go-live: what is tested is what goes live")] : [];
  return [line(`After Gate B, Publish changes ${plural(changes.length, "setting")}:`), ...changes.map(door).sort((a, b) => a[0] - b[0]).map((x) => x[1]), ...costAtLive(changes, "not yet").map((l) => ({ ...l, indent: 1 }))];
}

const moves = (changes: readonly GoLiveChange[]) => changes.map((c) => c.says.replace(/^changes /, "")).join("; ");
/** What go-live changes of how much it does, which no test ran. Marked where the change stands; the cost section repeats it plainly. */
function costAtLive(changes: readonly GoLiveChange[], at: "not yet" | "tested"): BlockLine[] {
  const moved = changes.filter((c) => c.volume);
  if (!moved.length) return [];
  const looser = moved.filter((c) => c.volume!.looser);
  const what = `Go-live changes how much it does: ${moves(moved)}${looser.length ? `. ${looser.length === moved.length ? "That" : `The ${looser.map((c) => /the (.*?) of /.exec(c.says)?.[1] ?? "bar").join(" and ")}`} may let more records through` : ""}`;
  if (at === "not yet") return [line(`${what}. Tests run at the tested setting, so the cost they measure is for that one. What it costs at the live one isn't known`, "warn")];
  // How often it starts, and on how many, is counted in a pass and a month.
  if (moved.every((c) => /^trigger /.test(c.raw))) return [line(`${what}. The costs of a pass and of a month go by the live setting, where they can be told`, "warn")];
  return [line(`${what}. The measured cost is for the tested setting. What it costs at the live one isn't known`, "warn")];
}
const plainly = (lines: readonly BlockLine[]): BlockLine[] => lines.map((l) => ({ ...l, severity: "info" as const }));

const needsDone = (x: GateAFacts["owed"][number]): BlockLine[] => [
  line(`${x.afterGoLive ? "Only after go-live" : "Before go-live"}, you: ${x.key}: ${stop(x.what)}${x.find ? ` (${x.find})` : ""}. Until then: ${x.without}${x.check ? `. ${x.check}` : ""}`, x.afterGoLive ? "warn" : "info"),
];

function answersAtA(x: GateAFacts): BlockLine[] {
  const { list, groups: g } = x;
  if ("problem" in list) return [line(`What approving needs from you can't be listed: ${list.problem}`, "bad")];
  const { asks, settled } = list;
  // What the approval would sign for (consents.ts), the same list the question at a terminal names.
  const signs = consentsAtA(list, "all");
  const kept = signs.filter((c) => c.kept);
  const accepts = signs.filter((c) => !c.kept && (c.in === "acceptedByYes" || c.in === "holdoutsDecision"));
  const lines: BlockLine[] = [];
  if (asks.length) {
    if (x.ownNumbers) lines.push(line(`${x.ownNumbers}.`, "warn"));
    lines.push(line(`Gate A needs your yes to ${asks.length === 1 ? "this" : `these ${asks.length}`}:`));
    for (const a of asks) {
      lines.push(line(a.text, a.kind === "decision" ? "info" : "warn", 1));
      const d = a.decision && x.decisions.find((y) => y.asked && y.name === a.decision!.name);
      // "Hold it, and tell nobody" may be what the workflow does. Build is told it as it stands here, and starts.
      if (d?.follow && d.options?.some((o) => o.recommended && o.doubted)) lines.push(line("As recommended, this builds this version, whatever its text says", "warn", 2));
      for (const o of d?.options ?? []) if (!o.recommended || !d!.recommendation) lines.push(line(`${optionLabel(o, d!.options!.find((y) => y.recommended) ?? null, d!.follow)}: ${o.id ? `${o.id}: ` : ""}${o.what}`, "info", 2));
    }
    if (x.rulings) lines.push(line("What the planner wrote about it (needs-ruling.md):"), ...x.rulings.split("\n").filter((l) => l.trim()).map((l) => line(`│ ${l}`, "info", 1)));
  }
  const says: BlockLine[] = [
    ...(settled ? [line("Not asked, because the plan keeps your answer from Clarify:"), ...settled.lines.map((l) => said(line(l, "info", 1))), line(settled.change, "dim", 1)] : []),
    ...(kept.length ? [said(line(`Kept from your earlier approval: ${kept.map((k) => k.text).join("; ")}`))] : []),
    ...(accepts.length ? [line("Approving also accepts:"), ...accepts.map((a) => said(line(a.text, a.id === "field_budget" ? "warn" : "info", 1)))] : []),
    ...(x.guesses.length ? [line(`Approving accepts ${x.guesses.length === 1 ? "this guess, which" : `these ${x.guesses.length} guesses, which`} nobody confirmed:`), ...[...x.guesses].sort((a, b) => weight(a) - weight(b)).map((y) => line(`${stop(y.need)}: ${stop(y.taken)}${y.decides.length ? ` (decides: ${y.decides.map(stop).join("; ")})` : ""}`, weight(y) === 0 ? "warn" : "info", 1))] : []),
    ...(x.assumed.length ? [line(`Approving keeps ${x.assumed.length === 1 ? "this answer" : `these ${x.assumed.length} answers`}${!x.assumed.some((y) => y.accepted) ? ", which you didn't type" : x.assumed.length > 1 ? ", defaults and the agent's own" : ""}:`), ...x.assumed.map((y) => line(`${y.id} ${/[?.!:]$/.test(y.question) ? y.question : `${y.question}:`} ${y.answer} (${y.by})`, "info", 1)), ...(x.changeAssumed ? [line(`To change one: ${x.changeAssumed}`, "dim", 1)] : [])] : []),
    ...(x.standing?.length ? [line(`Your standing ${x.standing.length === 1 ? "answer" : "answers"} for every play of this client, and what this play made of ${x.standing.length === 1 ? "it" : "each"}:`), ...x.standing.map((s) => line(`${s.said}: ${s.by.length ? s.by.map((y) => `${y.id}: ${stop(y.answer)} (${y.by})`).join("; ") : "no question of this play names it, so check that the plan keeps to it"}`, s.by.some((y) => y.over) ? "warn" : "info", 1))] : []),
    ...taken(g.creates.signals.filter((l) => l.tone !== "dim")),
  ];
  const made = g.creates.creates.length && x.workflow ? /^\s*(\d+) field/.exec(g.creates.creates[1]?.text ?? "") : null;
  const saved = made ? /^\s*(\d+) saved audience/.exec(g.creates.creates[2]?.text ?? "") : null;
  if (made && saved && Number(made[1]) + Number(saved[1])) says.push(line(`Approving creates ${plural(Number(made[1]), "field")} and ${plural(Number(saved[1]), "saved audience")} in the client's Clay workspace`));
  if (!asks.length) lines.push(line(says.length || (x.sends && !x.sends.nothing) ? "No question to answer. Approving says yes to all of the above and to what stands here." : "Gate A needs nothing from you but your approval."));
  return [...lines, ...says];
}

/** The other plays that share people with this one, or can't be compared with it. The whole list is in the details. */
function otherPlays(x: { others?: ReviewLine[] }): BlockLine[] {
  const over = (x.others ?? []).filter((l) => l.tone === "warn");
  const head = x.others?.find((l) => l.tone === "heading");
  return over.length ? [...(head ? [line(head.text)] : []), ...over.map((l) => line(l.text.trim(), "warn", head ? 1 : 0))] : [];
}
/** What is newer than the plan: a mark for each thing, and what to do about it under it. */
const newer = (x: { moved?: ReviewLine[] }): BlockLine[] => taken(x.moved ?? []).map((l) => (l.indent ? said({ ...l, severity: "info" }) : l));
const allOthers = (x: { others?: ReviewLine[] }): GateSection[] => section("others", "The client's other plays, unfinished or live", (x.others ?? []).filter((l) => l.tone !== "heading").map((l) => line(l.text.trim(), l.tone === "dim" ? "dim" : "info")));

const unreadLedger = (x: { ledger?: string[] }): BlockLine[] => (x.ledger ?? []).map((l) => line(l, "bad"));

function doesAtA(x: GateAFacts): BlockLine[] {
  const p = x.plan;
  if (!x.workflow || !p) return [...asked(x), ...(x.reading ? [line(`Greenware read that as: ${x.reading.job}`)] : [])];
  return [
    ...asked(x),
    ...(p.starts.length ? p.starts.map((s) => line(`The plan starts by: ${stop(s)}`)) : [line("The plan declares nothing that starts it, so this can't say when it runs", "warn")]),
    p.steps.length ? line(`Its steps: ${p.steps.join(" · ")}`) : line("The plan has no table of its steps, so this can't list what it does", "warn"),
  ];
}

/**
 * What a person asked for or agreed to, against the plan. What the plan leaves out is `first`, with what sends it back;
 * that everything has a place, what the client has no data for and a plan that says nothing of it stand with the risks.
 */
function agreedAtA(list: GateAList | null): { first: BlockLine[]; rest: BlockLine[] } {
  if (!list?.agreed || !list.agreedSays) return { first: [], rest: [] };
  const { count, marked: out, facts } = list.agreedSays;
  const { state, change } = list.agreed;
  const head = line(count, state === "unchecked" ? "warn" : "info");
  const lines = [
    out.length ? said(head) : head,
    ...out.map((l) => line(l, "warn", 1)),
    // Nothing anybody could change in the plan, so it isn't marked.
    ...facts.map((l) => line(l, "info", 1)),
    ...(change ? [line(`To have one of these in the plan, send it back and name it: ${change}`, "dim", 1)] : []),
  ];
  return out.length ? { first: lines, rest: [] } : { first: [], rest: lines };
}

function blockA(x: GateAFacts): GateBlock {
  const { groups: g } = x;
  const list = "problem" in x.list ? null : x.list;
  const theirs = agreedAtA(list);
  const named = list?.risksSaid === "named";
  const asked = new Set([...(list?.asks ?? []).map((a) => a.flag?.value), ...(list?.waits ?? []).map((w) => w.key)]);
  const open = x.owed.filter((o) => !asked.has(o.key));
  const flagged = g.answers?.answers.filter((a) => a.some((l) => l.tone === "bad" || l.tone === "warn")) ?? [];
  const calm = g.answers?.answers.filter((a) => !flagged.includes(a)) ?? [];
  const acts = x.sends ? actsAtA(x.sends) : null;
  const inFront = (c: CutCount) => c.role === "source" || c.role === "suppression" || troubled(c) || offBy(c);
  const steps = x.sends ? [...x.sends.outside, ...x.sends.unknown, ...x.sends.reps, ...x.sends.audiences] : [];
  const why = new Map(x.sends?.unknown.map((s) => [s.n, `It ${s.why}`]));
  const details: GateSection[] = [
      ...wholeIdea(x),
      ...section("steps", "The plan's steps that act, or that Greenware can't judge, in full", steps.flatMap((s) => [line(`${s.n}. ${s.whole}`), ...(why.has(s.n) ? [line(why.get(s.n)!, "info", 1)] : [])])),
      ...allOthers(x),
      ...section("creates", "What approving creates", taken(g.creates.creates)),
      ...section("signals", "Signals", [...taken(g.creates.signals), ...taken(g.signalEvents)]),
      ...section("counts", "Every count read in Clay", [...(x.countedAt ? [line(`Counted ${x.countedAt}`)] : []), ...x.counts.map((c) => line(cutLine(c)))]),
      ...section("assumptions", "What Research inferred, and nobody confirmed", x.inferred.map((y) => line(`${stop(y.need)}: ${stop(y.taken)}`))),
      ...section("answers", g.answers?.heading.replace(/:$/, "") ?? "", calm.flatMap((a) => taken(a, -1))),
      ...section("golive", "What changes at go-live, as golive.md writes it", x.goLive.changes.map((c) => line(c.raw))),
      ...(x.workflow && x.plan ? firstReading(x.reading) : []),
      ...x.words.flatMap((w) => section("words", w.title, w.lines.map((l) => line(l)))),
      ...section("done", "To-dos", [...taken(g.creates.moved), ...taken(g.creates.later.filter((l) => !open.some((o) => l.text.includes(`): ${o.key}: `)))), ...taken(g.creates.done), ...taken(g.creates.reopened.filter((l) => l.tone === "dim")), ...taken(g.creates.rows.filter((l) => l.tone !== "warn"))]),
      ...section("declarations", "Functions and lookups Greenware can't see into", taken(g.creates.declarations.map((l) => ({ ...l, tone: undefined })))),
  ];
  const answers = answersAtA(x);
  const creates = answers.find((l) => /^Approving creates /.test(l.text))?.text;
  return {
    gate: "A",
    title: plainLine(`Gate A · ${x.ref}`),
    where: whereLine(x.where),
    sections: [
      ...section("first", "READ THIS FIRST", [
        ...unreadLedger(x), ...lostFirst(x), ...unshown(x), ...taken(g.lead), ...taken((x.lists ?? []).filter(warns)), ...taken(g.suppression), ...taken(g.replanned),
        ...(named ? g.risks.map((r) => line(`The plan itself says: ${r}`, "warn")) : []),
        ...theirs.first,
        ...(g.unreadable ? [line(`requirements.json can't be read (${g.unreadable}): blocked requirements may be hidden, so your ruling is needed before approving`, "bad")] : []),
        ...taken(g.creates.problem),
      ]),
      ...section("does", "DOES", doesAtA(x)),
      ...section("workbook", "THE WORKBOOK IT REBUILDS", taken(x.workbook ?? [])),
      ...section("acts", acts?.title ?? "WHEN YOU APPROVE", [...(x.runs ? [line(x.runs)] : []), ...(x.keeps ?? []).map((l) => line(l, "warn")), ...(acts?.lines ?? []), ...changesAtA(x.goLive, x.sends, x.plan?.starts ?? []), ...(acts?.open ?? [])]),
      ...section("who", "WHO", [
        ...(g.profile ? [line(g.profile.text, g.profile.warn ? "warn" : "info")] : []),
        ...whoGets(x.gets),
        ...taken(x.outs ?? []),
        ...taken((x.lists ?? []).filter((l) => !warns(l))),
        ...taken(x.records ?? []),
        ...x.counts.filter(inFront).map((c) => countLine(c, x.countedAt)),
        ...(x.privateFields.length ? [line(`Keeps private data about people in Clay: ${quoted(x.privateFields)}`, "warn")] : []),
        ...taken(g.creates.names, -2),
        ...(g.ownersFrom ? [said(line(g.ownersFrom))] : []),
        ...taken(g.reps),
      ]),
      ...section("cost", "COST", costAtA(x.cost, plainly(costAtLive(x.goLive.changes, "not yet")), x.workflow ? x.plan?.starts ?? [] : null)),
      ...section("risks", "COULD GO WRONG", [...newer(x), ...loudFirst([
        ...clashes(x.decisions, steps),
        ...(list?.risksSaid === "none" ? [line(NAMES_NO_RISK)] : named ? [] : g.risks.map((r) => line(r, "warn"))),
        ...theirs.rest,
        ...flagged.flatMap((a) => taken(a, -1)).map((l) => ({ ...l, text: l.text.trim().replace(/^(Q\d+) you: /, "Check what became of your answer to $1: ") })),
        ...taken(g.queries), ...taken(g.meanings),
        ...(g.holdouts ? [line(g.holdouts, "warn")] : []),
        ...taken(g.creates.ended, -1), ...taken(g.creates.leftover), ...taken(g.creates.reopened.filter((l) => l.tone !== "dim")),
        ...open.flatMap(needsDone),
        ...taken(g.creates.rows.filter((l) => l.tone === "warn")),
        ...lostRest(x),
        ...(g.notOnboarded ? [line(g.notOnboarded, "warn")] : []),
      ]), ...otherPlays(x)]),
      ...section("answer", "YOUR ANSWER", answers),
      ...more(x.ref, details),
    ],
    details,
    ...(creates ? { yes: plainLine(creates) } : {}),
    ...besides(x.movedShort, x.notLeftOutShort),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Gate B

export interface GateBFacts {
  gate: "B";
  ref: string;
  where: GateAFacts["where"] | null;
  ledger?: string[];
  others?: ReviewLine[];
  /** The client's decisions the draft was made without, and what puts them in. */
  decided?: ReviewLine[];
  moved?: ReviewLine[];
  movedShort?: string[];
  /** The plan's audiences that hold what they did at Gate A. The approval keeps these numbers, so they are on every screen. */
  held?: ReviewLine[];
  /** Why this can't be published as it was planned, and the command that plans it again. */
  replan?: string | null;
  /** The audit, or a file beside it, is no longer what Gate B can be approved on, and the command that gets the play on. */
  unaudited?: string | null;
  /** What the client's audience map says of whom the plan leaves out (ORCHID-746), one line each with its own tone: a red one is among the first lines at both gates. */
  notLeftOut?: ReviewLine[];
  /** The same in a few words, each with a row of its own beside a prompt. */
  notLeftOutShort?: string[];
  missing?: string[];
  idea?: string;
  /** Decompose's first reading of the idea. */
  reading?: Reading | null;
  /** The records each source audience holds, and what the plan expected. `now`: read in Clay when the play got here; null when Clay gave no count. */
  people?: { name: string; kind?: string | null; now: number | null; expected: string; /** Counted before the play got here. */ last?: true; /** The audience's id, where Clay was asked for the one a trigger of the draft runs on. */ id?: string; /** One of the plan's audiences, and not known to be one the draft runs on. */ planned?: true }[];
  isFunction?: boolean;
  report: GateBReport;
  /** Gate B's first lines, from confirmed.ts: what was confirmed on real records, then each warning about the tests, what the person has to check, and how much of the source was tested. */
  opening?: string[];
  /** The approved plan's own lines about what they have to check there. */
  toCheck?: StopLine[];
  goLive: GoLiveChanges;
  /** What a run was measured to cost, for the cost at a setting nobody tested. */
  measured: { total: number; /** The costliest run of this draft, finished or not. */ top?: { credits: number; part: boolean }; volume?: number | null } | null;
  /** The steps of the plan Gate A approved. Without them nothing in the draft can be called planned. */
  planned?: PlannedStep[] | null;
  /** The draft's steps, as Clay last showed them. */
  built?: BuiltSteps | null;
  /** What starts the plan, and what starts the draft once golive.md is applied. Not there for a play without a plan of steps. */
  starts?: { planned: PlannedStart[]; built: BuiltStart[] };
  cost: { measured: string; spent: string; others: string | null; signals: string[]; /** Clay's own figure for the draft, when no run was measured. */ estimate?: string | null } | null;
  /** This client's other published workflows with the same name or trigger, as Clay listed them when the play got here. */
  siblings?: { id: string; name: string; reasons: string[] }[];
  /** That this very draft is live already, as Clay showed it when the play got here. */
  itself?: string;
  /** When its first run would be, by the settings of the triggers that go live. */
  starting?: FirstRun[] | null;
  /** The plan's other sources, as Clay last counted them, free of charge. */
  sources?: { name: string; kind: string | null; now: number | null; expected: string }[];
  /** The monthly limits a person set. */
  monthCaps?: { id: string; credits: number }[];
  /** The limits a person set on one run. */
  runCaps?: { id: string; credits: number }[];
  /** The steps that publishing turns on and no whole test ran, null when nobody can tell which, and Clay's estimate of the whole draft. */
  untested?: { skipped: string[] | null; estimate: { total: number | null; atLeast: boolean; /** The draft has a waterfall, which Clay prices at the average of its providers. */ waterfall?: true; /** The functions it calls that have one inside, and those of which Clay didn't show enough to tell. */ inside?: string[]; unsure?: string[]; /** An older gw built the draft and never looked inside them. `atLeast`: Clay's estimate is only the least for another reason too. */ unseen?: { atLeast: boolean } } | null };
  /** Who the tested rows go to, or that nobody gets them or that Greenware can't tell. */
  got: { text: string; short: string | null; tone?: "bad" | "warn" } | null;
  /** Who gets what each step sends or writes, as built. */
  gets?: ReviewLine[];
  /** Which saved opt-out lists it applies or only checks, and what the tests showed of them. */
  outs?: ReviewLine[];
  /** What becomes of the client's saved opt-out lists (saved-lists.ts): the ones it has a step for, leaves out or can't use. */
  lists?: ReviewLine[];
  /** What a yes says of each saved opt-out list it doesn't apply and nobody decided about (saved-lists.ts undecidedAtB). */
  undecided?: { list: string; text: string }[];
  /** Which opt-out field or list it reads, and that a second record with the same email isn't confirmed (opt-out-records.ts). */
  records?: ReviewLine[];
  /** Audiences the plan leaves people out by that nothing going live uses. */
  suppression?: ReviewLine[];
  /** Published plays that the idea names, which keep running. */
  keeps?: string[];
  owed: ReviewLine[];
  /** Of those, the ones that hold the publish and that a person may publish without. */
  todos?: { key: string }[];
  /** A value the draft lacks, for which approving is refused whatever is typed after it. */
  refusal?: GateBRefusal | null;
  /** The commands that fetch what the workflow writes, once it is live. */
  results?: string[];
  later: ReviewLine[];
  repsChanged: ReviewLine[];
  /** The signals approved at Gate A, and where each stands. */
  signals: string[];
  trusts: string | null;
  /** The field that says who owns a record is another one than the plan was made with: this draft may name the wrong owners. */
  ownerMoved?: string | null;
  /** Rep tasks that go to an owner who left, against what was planned for one (play-reps.ts). */
  leftOwner?: string[];
  /** What the draft and its tests show of who owns a record, and of the people with several companies. */
  owners?: ReviewLine[];
}

const MARK = { passed: "✓", step_tested: "◇", failed: "✗", unverified: "?" } as const;
const CHECK: Record<GateBAssertion["status"], Severity> = { passed: "good", step_tested: "warn", failed: "bad", unverified: "warn" };
const SAID = { passed: "PASSED", step_tested: "STEP-TESTED", failed: "FAILED", unverified: "NOT PROVEN" } as const;
/** What a check that isn't on real records says next to its status. */
const BY: Partial<Record<Proof, string>> = {
  assumed: " (rests on something simulated Clay assumed, so not counted as confirmed on real records)",
  file: " (on rows of a file Greenware can't show is the client's own, not on real records)",
  copied: " (on rows copied from earlier runs, which Greenware can't show are the client's own, not on real records)",
  made_events: " (on events Greenware made)",
  graph: " (by reading the workflow)",
  unread: " (what it rests on couldn't be read, so not counted as confirmed on real records)",
  step_test: " (that step alone, on made-up inputs, not on real records)",
};
/** A pass that nothing anybody can vouch for confirmed, or that rests on what simulated Clay assumed. */
const weakly = (a: GateBAssertion) => a.status === "passed" && (!!a.assumptions?.length || a.by === "assumed" || (WEAK as readonly string[]).includes(a.by ?? ""));

/** A claim that the draft holds nothing that sends or writes. It only adds a mark, beside a step that is built to. */
const CLAIMS_NONE = /\b(?:no|zero|without any)\b[^.;:]*\b(?:writes?|sends?|enrol\w*|messages?|e-?mails?)\b|\bnothing (?:is |was |gets )?(?:sent|written|emailed)\b/i;

function doubts(a: GateBAssertion, outside: readonly string[]): string | null {
  if (!["passed", "step_tested"].includes(a.status) || !outside.length || !CLAIMS_NONE.test(`${a.statement ?? ""}. ${a.evidence}`)) return null;
  return `it speaks of no write or no send, and the draft has ${plural(outside.length, "step")} that ${outside.length === 1 ? "sends or writes" : "send or write"} outside Clay: ${quoted(outside)}`;
}

/** An audit suggestion about the law or about opt-outs is never small, whatever the audit rated it. */
const LAW = /\b(?:laws?|legal(?:ly)?|illegal|unlawful|gdpr|can-spam|regulat\w+|unsubscribe|opt(?:ed)?[ -]?outs?)\b/i;

/** The checks, then what the records say. The one place that words how far the tests prove this draft. */
function verdict(x: GateBFacts): BlockLine[] {
  const { report: r } = x;
  const c = r.confirmed;
  const real = r.realRecordsTested === null ? "" : `${plural(r.realRecordsTested, "real record")} tested`;
  const ids = (...of: GateBAssertion["status"][]) => r.assertions.filter((a) => of.includes(a.status)).map((a) => a.id);
  const [failed, open, stepped, passed] = [ids("failed"), ids("unverified"), ids("step_tested"), ids("passed")];
  const lines: BlockLine[] = [];
  if (c) {
    // How far the tests prove this draft, in the words every other screen uses for it.
    const [first, ...then] = x.opening ?? [];
    const sure = c.by.records.length && !c.by.unverified.length && !c.unchecked && !WEAK.some((k) => c.by[k].length) && !c.by.assumed.length;
    if (first) lines.push(line(first, c.by.failed.length ? "bad" : sure ? "good" : "warn"));
    // Every line of confirmedOpening is drawn: a new one there needs nothing here, and is marked. How much of the source was
    // tested is no warning, because a sample is what Verify plans.
    const drawn = then.map((l) => line(l, l.startsWith("Tested on ") ? "info" : "warn"));
    // The plan's own lines right after the questions they answer. An agent reads out both.
    drawn.splice(then.map((l) => l.startsWith("To check: ")).lastIndexOf(true) + 1 || then.length, 0, ...(x.toCheck ?? []).map((l) => said({ ...line(l.text), ...(l.lead ? { lead: l.lead } : {}) })));
    lines.push(...drawn);
  }
  const got = x.got ? [line(x.got.text, x.got.tone ?? "info")] : [];
  const rest = c && otherwiseConfirmed(c);
  lines.push(...(x.got?.tone ? got : []), ...(rest ? [line(rest)] : []), ...(x.got?.tone ? [] : got));
  if (r.assertions.length) {
    // Which ones they are. A cost cap that wasn't kept isn't in the counts above, so it is marked here.
    const counted = new Set(c ? [...c.by.failed, ...c.by.unverified, ...c.by.step_test] : []);
    const uncounted = (of: string[]) => of.some((id) => !counted.has(id));
    const which = [...(failed.length ? [`FAILED: ${failed.join(", ")}`] : []), ...(open.length ? [`NOT PROVEN: ${open.join(", ")}`] : []), ...(stepped.length ? [`STEP-TESTED only: ${stepped.join(", ")}`] : []), ...(failed.length || open.length || stepped.length ? (passed.length ? [`passed: ${passed.join(", ")}`] : []) : [`${c && !c.by.records.length || r.assertions.some(weakly) ? "Verify passed" : "All"} ${plural(r.assertions.length, "check")}${c && !c.by.records.length || r.assertions.some(weakly) ? "" : " passed"}`]), ...(real ? [real] : [])];
    lines.push(line(which.join(". ").replace(/\. (passed:)/, "; $1"), uncounted(failed) ? "bad" : uncounted([...open, ...stepped]) ? "warn" : "info"));
  }
  if (passed.length) lines.push(line(`What each passed check rests on, in Verify's words${x.ref ? `: gw show ${x.ref} --details` : " is below"}`));
  if (r.audit) lines.push(line(`Audit: ${r.audit.verdict === "pass" ? "passed" : "asks for changes"}${r.audit.findings.length ? `, ${plural(r.audit.findings.length, "finding")} below` : ""}`, r.audit.verdict === "pass" ? "good" : "bad"));
  lines.push(...r.mismatches.map((m) => line(m, "bad")), ...r.problems.map((p) => line(p, "bad")));
  if (r.uncheckedRows) lines.push(line(`An older Greenware counted these real records by Clay's label alone. Nothing checked whether an agent typed or uploaded them. To have them checked before you publish (an older play may run Build again first): ${r.uncheckedRows.fix}`, "warn"));
  if (r.csvRows) lines.push(line(csvRowsLine(r.csvRows), "warn"));
  if (r.runRows) lines.push(line(runRowsLine(r.runRows), "warn"));
  if (r.ownRows) lines.push(line(ownRowsLine(r.ownRows)));
  if (r.signalEventRows) lines.push(line(`${plural(r.signalEventRows.length, "tested row is a signal event", "tested rows are signal events")} a person added (Clay lists them as manual): ${r.signalEventRows.join(", ")}`, "warn"));
  if (r.madeEvents) lines.push(line(`${r.madeEvents.text}. They show what the workflow does with such an event; nobody observed one. They aren't counted as real records.`));
  if (r.madeEventsNote) lines.push(line(r.madeEventsNote.text, r.madeEventsNote.fix ? "warn" : "info"));
  if (r.madeEventsNote?.fix) lines.push(line(`To have it tested before you publish: ${r.madeEventsNote.fix}`, "info", 1));
  return lines;
}

/** The draft's steps that may act outside Clay once live, by what they are built to do. */
const letsOut = (r: GateBReport) => (r.draftSteps?.steps ?? []).filter((s) => s.why && !s.audiences && !s.gone);

/** Those of them that publishing sets going: one that stays off sends nothing until a person turns it on. */
const goesOn = (r: GateBReport) => letsOut(r).filter((s) => !s.off && (s.live !== false || r.draftSteps?.function));

/** Saves to Clay's own Audiences that start nothing else, that nothing changed and that no test leaves in doubt: what every play does. */
const ownSaves = (r: GateBReport) => (r.draftSteps?.steps ?? []).filter((s) => s.audiences && !s.starts && !s.moved && !s.changed && !s.began && !s.ran && !s.gone && !s.unprovenSave && !s.untestedInside && s.live !== null);

/** What publishing starts, by the triggers' settings. Marked when they don't say, unless the line on what starts the play is marked for that. */
function whenItStarts(x: GateBFacts): BlockLine[] {
  const says = publishStarts(x.starting ?? []);
  const marked = startsOf(x)?.pairs.some((p) => p.unlike.some((u) => u.what === "period" && u.is === "unclear"));
  return says ? [says.sure ? said(line(says.text)) : line(says.text, marked ? "info" : "warn")] : [];
}

/** `above`: steps that are marked already, by id. One is marked again only for what has changed since a test. */
function actsAtB(x: GateBFacts, above: ReadonlySet<string>, match: StepMatch | null): BlockLine[] {
  const { report: r } = x;
  const d: DraftSteps | undefined = r.draftSteps;
  const calm = ownSaves(r);
  const loud = (d?.steps ?? []).filter((s) => !calm.includes(s));
  const outside = goesOn(r);
  const lines: BlockLine[] = [
    ...(x.isFunction ? [line("Publishing makes this function available to every workflow in the workspace, and whatever live calls it uses this version from then on")] : []),
    ...whenItStarts(x),
    ...taken(staysOffLines(r.draftSteps ?? {})),
    ...(x.itself ? [line(x.itself.replace(/^./, (c) => c.toUpperCase()), "warn")] : []),
    ...(x.siblings ?? []).map((s) => line(`${s.id} "${s.name}" is live already, with the same ${s.reasons.join(" and ")}. It stays published next to this one, and Greenware can't unpublish it: do that in Clay first to replace it`, "warn")),
    ...(x.keeps ?? []).map((l) => line(l, "warn")),
  ];
  const go: GoLiveView | undefined = r.goLive;
  if (go && !go.edits.length && !go.problem) lines.push(x.goLive.missing ? noGoLive(x.goLive.missing, turnsOnTrigger((x.starting ?? []).map((r) => r.starts))) : line("Nothing changes at go-live: the tested draft goes live as it is"));
  // What can't be taken back, then what makes a run do or cost more, then what can be set back.
  const edits = (go?.edits ?? []).map((e, i): [number, BlockLine] => {
    const door = go!.doors[i];
    const c = x.goLive.changes.find((y) => y.raw === e);
    const opens = c?.runMode && outside.length;
    const why = opens ? `, which turns on ${quotedOnce(outside.map((s) => s.name))}. What ${outside.length === 1 ? "it sends or writes" : "they send or write"} can't be taken back` : door ? `. ${door.why.replace(/^./, (l) => l.toUpperCase())}` : "";
    const can = opens || door?.door === "one-way" ? "Can't be undone" : door ? "Can be set back" : "Greenware can't tell whether this can be undone";
    return [can === "Can't be undone" ? 0 : can === "Can be set back" ? 3 : 1, line(`${can}: ${c?.says ?? e}${why}`, can === "Can be set back" ? "info" : "warn")];
  });
  edits.push(...costAtLive(x.goLive.changes, "tested").map((l): [number, BlockLine] => [2, l]));
  lines.push(...edits.sort((a, b) => a[0] - b[0]).map((e) => e[1]));
  for (const l of d ? draftStepLines({ ...d, steps: loud }) : []) {
    const again = l.step && above.has(l.step.id) && !l.step.moved && !l.step.changed && !l.step.began;
    const pair = l.step?.why ? match?.pairs.find((p) => p.step.id === l.step!.id) : undefined;
    const aside = [
      ...(pair?.places ?? []).filter((p) => p.is === "unsaid").map((p) => `Its ${p.key} is ${p.value}, which the plan doesn't name`),
      ...((unsure) => (unsure.length ? [`Greenware can't tell whether it is on the route of ${listed(unsure)} that the plan put it on`] : []))(match?.moved?.find((m) => m.step.id === l.step?.id)?.unsaid ?? []),
      ...(pair?.plan.says ? [`The plan's words: ${pair.plan.says}`] : []),
    ];
    lines.push(line(`${l.text.trim()}${aside.length ? `${/[.!?]$/.test(l.text.trim()) ? "" : "."} ${aside.map(stop).join(". ")}` : ""}`, l.heading || again ? "info" : "warn", l.heading || !l.step ? 0 : 1));
  }
  if (r.sendBack && r.sendBack !== r.madeEventsNote?.fix) lines.push(line(`To have Build correct this and the steps tested before you publish: ${r.sendBack}`, "info", 1));
  if (r.inFunction) lines.push(line(r.inFunction, "info", 1));
  if (outside.some((s) => /campaign|sequence|enrol/i.test(`${s.name} ${s.why}`))) lines.push(line("Greenware doesn't start email sequences that are still drafts. A step that adds people to a running campaign does act"));
  lines.push(...(x.results ?? []).map((c) => line(resultsLine(c, false))));
  return lines;
}

/** What starts the draft against what starts the plan. Null when there is nothing to compare with. */
const startsOf = (x: Pick<GateBFacts, "starts">): StartMatch | null => (x.starts?.planned.length ? matchStarts(x.starts.planned, x.starts.built) : null);
/** Whether the draft is known to start as the plan does: the plan's runs a month are its own only then. */
const startsAsPlanned = (x: Pick<GateBFacts, "starts">, m = startsOf(x)): boolean => !x.starts || (!!m && !m.added.length && !m.dropped.length && m.pairs.every((p) => !p.unlike.length));
/** A number a trigger's sentence sets as a bound. Its others say what the audience is, such as "the last 45 days". */
const BOUND = /\b(?:batch\w*|max\w*|cap\w*|limit\w*|at most|up to)\b[^.;,]{0,20}?\d[\d,]*|\d[\d,]*[^.;,]{0,12}\b(?:(?:per|a|each) (?:run|batch|pass)|at a time)\b/gi;
function startNumbers({ plan, step }: StartPair): Numbers {
  const own = (plan.says ?? "").replace(/"[^"]*"/g, " ");
  const n = compareNumbers(saidNumbers([...own.matchAll(BOUND)].map((m) => m[0]).join(". ")), step.numbers);
  const all = saidNumbers(own);
  // A number the sentence has and that isn't worded as a bound is neither missing nor known to be this one.
  const elsewhere = n.more.length > 0 && !n.missing.length && compareNumbers(all, step.numbers).more.length === 0;
  return elsewhere ? { ...n, more: [], unsure: true, said: all } : n;
}
/** What isn't known to be the plan's about some numbers, in words: every one the draft holds, by its setting. */
function numberWords(n: Numbers): string {
  const built = n.built.map(wordOf).join(", ");
  return n.missing.length ? `Planned: ${n.missing.map(wordOf).join(", ")}. Built: ${built || "no such fixed number"}`
    : n.more.length ? `Built: ${built}; the plan names ${n.said.length ? `only ${n.said.map(wordOf).join(", ")}` : "no number"}`
    : `Built: ${built}. Greenware can't tell which of the plan's numbers ${n.built.length === 1 ? "it is" : "each one is"}`;
}
const odd = (n: Numbers | null): n is Numbers => !!n && (n.missing.length > 0 || n.more.length > 0 || n.unsure);
const starter = (b: BuiltStart) => `${b.type}${b.on ? ` on ${b.on.label}` : ""}`;

/** The differences in what starts the play, each a marked line: it decides who enters, and how often. */
function startsFirst(m: StartMatch | null): BlockLine[] {
  if (!m) return [];
  return [
    ...m.added.map((b) => line(`Not in the plan you approved: another trigger that starts this play, ${starter(b)}`, "warn")),
    ...m.pairs.flatMap((p) => { const at = p.unlike.filter((u) => u.is === "other"); return at.length ? [line(`Not as you approved it: what starts this play. Planned: ${at.map((u) => u.planned).join(", ")}. Built: ${at.map((u) => u.built).join(", ")}`, "warn")] : []; }),
    ...m.pairs.filter((p) => odd(startNumbers(p))).map((p) => line(`Check the numbers of what starts this play. ${numberWords(startNumbers(p))}`, "warn")),
    ...m.dropped.map((p) => line(`Not built, though you approved it: ${p.name ? `the trigger ${called(p.name)}` : "a trigger"} that starts this play${p.type ? ` (${p.type})` : ""}.${p.says ? ` The plan's words: ${words(p.says)}` : ""}`, "warn")),
  ];
}

function doesAtB(x: GateBFacts): BlockLine[] {
  const { report: r } = x;
  const lines = asked(x);
  const m = startsOf(x);
  if (x.isFunction) lines.push(line("Starts when something live calls it"));
  for (const t of r.goLive?.triggers ?? []) {
    const pair = m?.pairs.find((p) => p.step.id === t.id);
    const unsure = pair?.unlike.filter((u) => u.is === "unclear") ?? [];
    // A plan that can't be read has its own line at the top.
    const unread = !!x.starts && !m && !!x.planned;
    const beside = [
      ...(pair?.unlike.some((u) => u.is === "other") ? ["That isn't what you approved"] : []),
      ...(unsure.length ? [`Greenware can't tell whether that is as planned: ${unsure.map((u) => `${u.planned}, and ${u.built === t.type ? "the draft has " : u.what === "period" && !/draft|Greenware/.test(u.built) ? "the draft starts " : ""}${u.built}`).join("; ")}`] : []),
      ...(m?.added.some((b) => b.id === t.id) ? ["It isn't in the plan you approved"] : []),
      ...(unread ? ["Greenware can't read in the plan what starts it, so it can't compare that"] : []),
      ...(pair?.plan.says ? [`The plan's words: ${words(pair.plan.says)}`] : []),
    ];
    const says = `Starts by ${t.type}${t.audience ? ` on ${t.audience}` : ""}${t.schedule ? `, ${t.schedule}` : ""}${t.endDate ? `, until ${t.endDate}` : ""}${t.batch ? (/^none/.test(t.batch) ? ". No limit per run: each run takes the whole audience" : `. ${t.batch}`) : ""}`;
    lines.push(line([says, ...beside].join(". "), pair?.unlike.length || unread || m?.added.some((b) => b.id === t.id) ? "warn" : "info"));
  }
  if (r.goLive && !r.goLive.triggers.length) lines.push(line("The draft has no trigger on record, so this can't say when it runs", "warn"));
  if (r.builtSteps.length) lines.push(line(`The steps that were built: ${r.builtSteps.join(" · ")}`));
  return lines;
}

const records = (n: number) => `${number(n)} record${n === 1 ? "" : "s"}`;
/** Records by what they are, where Clay says so: `38 people`, `1 company`. */
const counted = (n: number, kind?: string | null): string => {
  const [one, many] = /^(?:contacts?|people|person)$/i.test(kind ?? "") ? ["person", "people"] : /^(?:accounts?|compan(?:y|ies))$/i.test(kind ?? "") ? ["company", "companies"] : ["record", "records"];
  return `${number(n)} ${n === 1 ? one : many}`;
};
const NUMBER = /^[\s~≈<>≤≥]*\d+(?:[.,]\d+)*\s*[km]?\b(?:\s*(?:-|–|to)\s*~?\d+(?:[.,]\d+)*\s*[km]?\b)?/iu;
const claims = (expected: string) => oneLine(expected.replace(NUMBER, "")).split(" ").length > 3;
/** The number the plan expected of a count, as it writes it. What else it says there is a claim about the plan, not about what was built, so it stands in the details. */
const expecting = (expected: string): string => (!expected ? "" : `; the plan expected ${claims(expected) ? NUMBER.exec(expected)?.[0].trim() ?? words(expected) : expected}`);

/** Who it reaches now: the audience's own size, beside what the plan expected. */
function whoAtB(x: GateBFacts): BlockLine[] {
  return [
    ...(x.people ?? []).map((p) => p.now === null
      ? line(`Clay gave no count for ${p.name}, so how many records it reaches isn't known`, "warn")
      : line(`${p.last ? `Clay held ${counted(p.now, p.kind)} when it was last counted, in ${p.name}` : `It reaches ${counted(p.now, p.kind)} now, in ${p.name}`}${expecting(p.expected)}`, far(p.now, p.expected) || !p.now ? "warn" : "info")),
    ...(x.sources ?? []).map((s) => s.now === null
      ? line(`Clay gave no count for ${s.name}, another source of the plan, so how many qualify there isn't known`, "warn")
      : line(`${counted(s.now, s.kind)} ${s.now === 1 ? "qualifies" : "qualify"}, counted for free: ${s.name}, another source of the plan${expecting(s.expected)}`, far(s.now, s.expected) || !s.now ? "warn" : "info")),
    ...(x.report.goLive?.triggers ?? []).flatMap((t) => (t.live ?? []).map((l) => line(l))),
    ...whoGets(x.gets),
    ...taken(x.outs ?? []),
    ...taken(x.lists ?? []),
    ...taken(x.records ?? []),
    ...taken(x.held ?? []),
    ...taken(x.owners ?? []),
  ];
}

/** The plan's records a month against the ones there are: its runs are one per record. Null when either isn't a number. */
function growth(people: GateBFacts["people"] = []): { now: number; planned: number } | null {
  if (!people.length) return null;
  let [now, planned] = [0, 0];
  for (const p of people) {
    const want = expectedRange(p.expected);
    if (p.now === null || !want) return null;
    now += p.now;
    planned += (want[0] + want[1]) / 2;
  }
  return planned > 0 ? { now, planned } : null;
}

/** What one record costs once live. `notes`: what made the figure, a sentence each. */
interface Each extends Cost { notes: string[] }
/** The steps' settings that go-live changes, but for the run mode: no test ran them as they go live. A trigger's say how many records there are, and how often. */
const untried = (x: Pick<GateBFacts, "goLive">) => x.goLive.changes.filter((c) => (c.other ?? !c.runMode) && !/^trigger /.test(c.raw));

function eachRecord(x: CostFacts): Each | null {
  const m = x.measured;
  if (!m) return null;
  const { skipped = [], estimate = null } = x.untested ?? {};
  const moved = untried(x);
  const highest = Math.max(m.total, m.top?.credits ?? 0);
  const some = !skipped || skipped.length > 0;
  const its = (total: number) => `Clay's estimate of the whole draft, ${number(total)} a record,`;
  const cost = recordCost({ mean: m.total, highest, part: m.top?.part }, estimate, [
    ...(moved.length ? [`No test ran what go-live changes: ${moves(moved.slice(0, 2)).split("; ").map((s) => cut(s, 120)).join("; ")}${moved.length > 2 ? `; and ${plural(moved.length - 2, "more setting")}` : ""}`] : []),
    ...(x.goLive.problem ? ["golive.md can't be read, so nobody knows what else changes"] : []),
    ...(estimate?.total == null ? ["Clay gave no estimate of the whole draft"]
      : estimate.waterfall ? [`${its(estimate.total)} takes the average of a waterfall's providers, so a record can cost more`]
      : estimate.inside?.length ? [`${its(estimate.total)} takes the average of a waterfall's providers, in the function ${estimate.inside.join(", ")} it calls, so a record can cost more`]
      : estimate.unsure?.length ? [`${its(estimate.total)} may take the average of a waterfall's providers: it isn't known whether the function ${estimate.unsure.join(", ")} it calls has one`]
      : !usable(estimate) ? [`${its(estimate.total)} is only the least it can cost`]
      : some && estimate.total < highest ? [`${its(estimate.total)} is lower than what the tests cost without the steps they skipped`] : []),
  ]);
  return {
    ...cost,
    notes: [
      ...(!skipped ? ["Publishing may turn on steps that the tests skipped, and Greenware can't tell which"] : skipped.length ? [`The tests skipped ${listed(skipped.map((name) => ({ name })))}, which publishing turns on`] : []),
      ...(cost.high > cost.low ? [`The ${cost.atLeast.length ? "" : "upper "}figure is ${estimate?.total === cost.high ? "Clay's estimate of the whole draft" : "the costliest test run"}, ${number(cost.high)} a record`] : []),
    ],
  };
}

const whole = (n: number) => number(Math.round(n));

/** The plan's runs a month. */
const plannedRuns = (x: CostFacts): number | null => x.measured?.volume ?? null;

/** So many runs in words. */
interface Counted extends Runs { how: string }
/** What isn't known, why, and what a person can do to know it. */
interface Untold { why: string; then?: string }
type Told = Counted | Untold;

const TIMES = "One pass costs that many times what one record does";

/** The names in a trigger's label: the quoted ones, or all of it. */
const namesIn = (label: string) => { const quoted = [...label.matchAll(/"([^"]+)"/g)].map((m) => m[1]!); return (quoted.length ? quoted : [label]).map((n) => n.trim().toLowerCase()); };
/** Whether the draft starts on the plan's audience, by its id or its name. Only then do the plan's numbers say anything of it. */
const sameSource = (p: StartPair | undefined): boolean =>
  !!p?.plan.on && !!p.step.on && (p.plan.on.ids.includes(p.step.on.id) || namesIn(p.step.on.label).some((n) => namesIn(p.plan.on!.label).includes(n)));

/** `uncounted`: why no number says how many records it takes, where none does. */
type Timed = Volume & { kind?: string | null; uncounted: Untold };
/** The schedule that goes live, and how many records each start of it takes. Null when nothing in the draft runs on a schedule. */
function volumeOf(x: CostFacts): Timed | Untold | null {
  if (!x.starts) return { why: "Greenware can't read what starts the draft", then: `Open its triggers in Clay to see how many records each start takes. ${TIMES}` };
  const timed = x.starts.built.filter((b) => onSchedule(b.type));
  if (!timed.length) return null;
  if (timed.length > 1) return { why: `the draft has ${timed.length} schedules`, then: `Open each schedule in Clay to see how many records it takes. ${TIMES}` };
  const [t] = timed as [BuiltStart];
  const pair = startsOf(x)?.pairs.find((p) => p.step === t);
  // A plain timer starts one run each time, with no record behind it.
  const timer = t.type === "scheduled";
  const own = timer ? pair?.plan.type === t.type : sameSource(pair);
  const pace = plannedPace(pair?.plan.says ?? "");
  const all = x.people ?? [];
  const its = timer ? [] : all.filter((p) => !p.planned && (p.id === undefined || p.id === t.on?.id));
  const plans = timer || !own ? [] : its.length ? its : all.filter((p) => p.planned);
  const sum = (of: typeof all, n: (p: (typeof all)[number]) => number | null) => (of.length && of.every((p) => n(p) !== null) ? of.reduce((all, p) => all + n(p)!, 0) : null);
  const now = its.length ? its : plans;
  // What was counted when the plan was made is one of the plan's numbers, never today's.
  const today = timer ? 1 : now.some((p) => p.last) ? null : sum(now, (p) => p.now);
  const wants = plans.flatMap((p) => { const most = Math.max(expectedRange(p.expected)?.[1] ?? 0, p.last ? p.now ?? 0 : 0); return most > 0 ? [most] : []; });
  const runs = own ? plannedRuns(x) : null;
  const others = x.starts.built.filter((b) => b !== t && b.type !== "manual").map((b) => b.type);
  return {
    plan: { runs, hours: typeof pace === "number" ? pace : null, expects: wants.length ? wants.reduce((a, b) => a + b, 0) : null }, today, hours: builtPace(t.schedule), ...(t.batch ? { batch: t.batch } : {}),
    ...(now.length && new Set(now.map((p) => p.kind)).size === 1 ? { kind: now[0]!.kind } : {}),
    unsure: [
      ...(today === null ? ["How many records it holds today isn't known"] : []),
      ...(runs !== null && typeof pace !== "number" ? ["Greenware can't tell how many a start the plan counts on"] : []),
    ],
    beside: others.length ? [`It also starts by ${others.join(" and ")}, and how often isn't known`] : [],
    uncounted: today === 0 ? { why: "nobody is in its audience today, and the plan gives no number for it", then: `Think how many records you expect in it. ${TIMES}` }
      : !t.on ? { why: "the draft doesn't say which audience it takes them from", then: `Open its trigger in Clay to see which audience it runs on and how many records that holds. ${TIMES}` }
      : { why: !own ? "Clay gave no count of its audience, and that isn't known to be the plan's" : "neither Clay nor the plan says how many records it takes", then: `Open its audience in Clay to see how many records it holds. ${TIMES}` },
  };
}
const counting = (r: Runs, v: Timed, does: "takes" | "reaches"): string => {
  const now = v.today === null ? "" : ` (it ${does} ${number(v.today)} now)`;
  return r.by === "today" ? `the ${counted(v.today!, v.kind)} it ${does} now`
    : r.by === "batch" ? (v.today !== null && v.today > v.batch! ? `${number(v.batch!)} of the ${counted(v.today, v.kind)} it reaches now, by its batch size` : `the ${counted(v.batch!, v.kind)} its batch size lets through`)
    : r.by === "expects" ? `the ${counted(v.plan.expects!, v.kind)} the plan expects${now}`
    : `the plan's ${counted(Math.ceil(r.runs), v.kind)} a start${now}`;
};

/** One start of the schedule that goes live. */
function passOf(x: CostFacts): Told | null {
  const v = volumeOf(x);
  if (!v || "why" in v) return v;
  const r = runsAStart(v);
  return r ? { ...r, how: `, for ${counting(r, v, "takes")}` } : v.uncounted;
}

/** A month of what goes live: by its schedule, or by the plan's runs a month where something else starts it. */
function monthOf(x: CostFacts): Told {
  const v = volumeOf(x);
  const [planned, asIs] = [plannedRuns(x), startsAsPlanned(x)];
  if (v && !("why" in v) && v.hours) {
    const [r, start] = [runsAMonth(v), runsAStart(v)];
    if (!r || !start) return v.uncounted;
    const same = !!v.plan.hours && Math.abs(v.plan.hours - v.hours) < 1e-6;
    return { ...r, how: r.by === "plan" && same && planned !== null ? ` at the plan's ${plural(Math.round(planned), "run")} a month${v.today === null ? "" : ` (it reaches ${number(v.today)} now)`}` : `, ${often(v.hours)} for ${counting(start, v, "reaches")}` };
  }
  if (planned !== null && asIs) {
    const g = growth(x.people);
    const more = !!g && g.now > g.planned;
    return {
      runs: planned * (more ? g.now / g.planned : 1), by: more ? "today" : "plan", how: more ? ` for the ${records(g.now)} ${x.people!.some((p) => p.last) ? "last counted" : "it reaches now"}` : ` at the plan's ${plural(Math.round(planned), "run")} a month`,
      atLeast: [v && "why" in v ? v.why.replace(/^./, (c) => c.toUpperCase()) : "Nothing holds back more runs than the plan counts on"],
    };
  }
  if (planned === null && !v) return { why: "the plan gives no volume" };
  const m = startsOf(x);
  return { why: m?.added.length || m?.dropped.length || m?.pairs.some((p) => p.unlike.some((u) => u.is === "other"))
    ? "the draft doesn't start the way the plan counted on"
    : "Greenware can't tell whether the draft starts as often, and for the same records, as the plan counted on" };
}

type CostFacts = Pick<GateBFacts, "measured" | "untested" | "goLive" | "people" | "starts" | "isFunction">;
/** For so many runs, what they cost, and why there can be more of them. */
type Costed = Counted & { cost: Cost };
export interface LiveCosts {
  /** One record through the workflow. Null when no whole test run has completed. */
  record: Each | null;
  /** One start of its schedule, null when it has none, and a month: in credits, for so many runs, or why that can't be told. */
  pass: Costed | Untold | null;
  month: Costed | Untold;
}
const UNTESTED = "no whole test run of this draft has completed";
/** What it costs once live: the one source of every cost line at Gate B, of what stands beside its prompt, and of what is held against a limit. */
export function liveCosts(x: CostFacts): LiveCosts {
  const record = eachRecord(x);
  const of = <T extends Told | null>(t: T) => (!t || "why" in t ? t : record ? { ...t, cost: costOf(t, record) } : { why: UNTESTED });
  return { record, pass: x.isFunction ? null : of(passOf(x)) as LiveCosts["pass"], month: x.isFunction ? { why: "nobody knows how often it is called" } : of(monthOf(x)) as LiveCosts["month"] };
}

/** What a cost says of a limit a person set. Only one that is known to be kept needs no line. */
function limitLine(id: string, cost: Cost, limit: number, how: string, n: (x: number) => string, more: readonly string[] = []): BlockLine[] {
  const [is, set] = [creditWords(cost, how, n), number(limit)];
  switch (againstLimit(cost, limit)) {
    case "over": return [line(`Over a cost limit a person set: ${id}: ${is}, above the ${set} a person set${sentences(more)}`, "warn")];
    case "may": return [line(`May go over a cost limit a person set: ${id}: ${is}. ${cost.atLeast.length ? `The limit is ${set}` : `Only the lower figure is within the ${set} a person set`}${sentences(more)}`, "warn")];
    case "unknown": return [line(`Can't tell whether it keeps a cost limit a person set: ${id}: ${is}. The limit is ${set}${sentences(more)}`, "warn")];
    case "within": return [];
  }
}
function limitLines(x: Pick<GateBFacts, "runCaps" | "monthCaps">, { record, month }: LiveCosts): BlockLine[] {
  const unknown = (id: string, limit: number, per: string, why: string) => line(`Can't tell whether it keeps a cost limit a person set: ${id}: what a ${per} costs isn't known, because ${why}. The limit is ${number(limit)}`, "warn");
  return [
    ...(x.runCaps ?? []).flatMap((c) => (record ? limitLine(c.id, record, c.credits, " a run", number) : [unknown(c.id, c.credits, "run", UNTESTED)])),
    ...(x.monthCaps ?? []).flatMap((c) => ("why" in month ? [unknown(c.id, c.credits, "month", month.why)] : limitLine(c.id, month.cost, c.credits, ` a month${month.how}`, whole, month.atLeast))),
  ];
}
const MONTH = "A month, once it is on: ";
const upper = (s: string) => s.replace(/^./, (c) => c.toUpperCase());
const sentences = (of: readonly string[]) => of.map((s) => `. ${s}`).join("");
/**
 * A cost and the same for the one row beside a prompt, both written from the one record: the figure first there, so that a
 * narrow screen never cuts it, and what makes it "at least" right after.
 */
const costLine = (lead: string, cost: Cost, per: string, how: string, n: (x: number) => string, rest: string, severity: Severity): BlockLine =>
  ({ ...line(`${lead}${creditWords(cost, how, n)}${rest}`, severity), short: `${upper(creditWords(cost, `${per}${how}`, n))}${sentences(cost.atLeast.slice(0, 1))}` });

/** The way to an exact figure, where nothing but the gw that built the draft makes it "at least": a Build looks inside the functions it calls. */
function buildAgainForCost(x: GateBFacts): BlockLine[] {
  const e = x.untested?.estimate;
  if (!e?.unseen || !e.unsure || !x.ref) return [];
  const { unseen, unsure, ...known } = e;
  if (eachRecord({ ...x, untested: { ...x.untested!, estimate: { ...known, atLeast: unseen.atLeast } } })?.atLeast.length !== 0) return [];
  const [them, one] = unsure.length === 1 ? [`the function ${unsure[0]}`, "it has"] : [`the functions ${unsure.join(", ")}`, "one of them has"];
  return [line(`An older gw built this draft and didn't look inside ${them}. Building it again does, and tests it again: unless ${one} a waterfall, or Clay doesn't show it, what a record costs is then an exact figure: gw reject ${x.ref} --gate B --to build --comment "build it again to look inside the functions it calls"`)];
}

/** Three costs, each by its name: testing, which is over; one pass of the schedule; and a month of them. */
function costAtB(x: GateBFacts): BlockLine[] {
  if (!x.cost) return [];
  const costs = liveCosts(x);
  const { record, pass, month } = costs;
  const run = x.cost.measured;
  const live = !record || (!record.atLeast.length && record.low === record.high) ? "" : `, and once live ${creditWords(record, "", number).replace(" credits", "")}`;
  const rests = `${untried(x).length ? "costs, at the tested setting," : "costs"} ${run}${live}${sentences([...(record?.atLeast ?? []), ...(record?.notes ?? [])])}`;
  const one = `One record through the workflow, a run, ${rests}`;
  const events = [...new Set((x.report.goLive?.triggers ?? []).flatMap((t) => runFor(t.type) ?? []))].join("; ");
  const loud: Severity = record?.atLeast.length ? "warn" : "info"; // once for each cause: the month's line says it again without a mark
  const none = `No scheduled pass${events ? `: it is ${events}` : ""}`;
  /** Without a pass to price, a run is what stands beside the prompt. */
  const beside = (text: string, then: string): BlockLine => ({ ...line(text, loud), ...(record ? { short: `${upper(creditWords(record, " a run", number))}${then}${sentences(record.atLeast.slice(0, 1))}` } : {}) });
  const passes = !record ? line(`One scheduled pass: not known, because ${UNTESTED}`)
    : pass && !("why" in pass) ? costLine("One scheduled pass: ", pass.cost, " a scheduled pass", pass.how, whole, `${sentences(pass.atLeast)}. ${one}`, loud)
    : beside(pass ? `One scheduled pass: not known, because ${pass.why}${pass.then ? `. ${pass.then}` : ""}. ${one}` : `${none}. ${one}`, pass ? ", and what one scheduled pass costs isn't known" : `. ${none}`);
  return [
    line(`Testing, once: used ${x.cost.spent}. The limit covers all of this play's tests`), ...(x.cost.others ? [line(`Not counted: ${x.cost.others}`)] : []),
    ...(x.isFunction ? [record ? beside(`A run ${rests}${"why" in month ? `. No monthly figure, because ${month.why}` : ""}`, "") : line(`A run: ${run}`)] : [passes, monthLine(x, record, month)]),
    ...buildAgainForCost(x),
    ...(x.cost.estimate ? [line(`Clay's estimate, which no test checked: ${x.cost.estimate}`)] : []),
    ...plainly(costAtLive(x.goLive.changes, "tested")),
    ...limitLines(x, costs), ...x.cost.signals.map((s) => line(s, "warn")),
  ];
}
function monthLine(x: CostFacts, record: Each | null, month: LiveCosts["month"]): BlockLine {
  if ("why" in month) return line(`${MONTH}${record && !startsAsPlanned(x) ? "can't be told" : "not known"}, because ${month.why}`);
  const v = volumeOf(x);
  const [planned, built] = v && !("why" in v) ? [v.plan.hours, v.hours!] : [null, null];
  const runs = plannedRuns(x);
  const g = growth(x.people);
  const other = !!planned && !!built && Math.abs(planned - built) > 1e-6 && runs !== null ? planned / built : null;
  const says = [
    ...[...record!.atLeast, ...record!.notes].slice(0, 1),
    ...(other ? [`The draft starts ${often(built!)} and the plan counted on ${often(planned!)}: ${other >= 1 ? `${number(Math.round(other * 10) / 10)} times` : `${Math.round(other * 100)}%`} as often as you approved`] : []),
    ...(runs !== null && startsAsPlanned(x) && !month.how.includes("at the plan's") ? [`The plan counts on ${plural(Math.round(runs), "run")} a month${g ? ` for about ${number(Math.round(g.planned))}` : ""}`] : []),
    ...month.atLeast,
  ];
  // A plan that expects more people than its own runs a month say is no news of the draft: the line has both numbers.
  const far = runs !== null && month.by !== "expects" && month.runs >= 2 * runs;
  return costLine(MONTH, month.cost, " a month once on", month.how, whole, sentences(says), far || (other ?? 0) > 1 ? "warn" : "info"); // that the most isn't known is marked once, on the line above
}

/** One check with everything said about it. Evidence is never cut: what it says last can be what matters. */
function checkLines(r: GateBReport, a: GateBAssertion, evidence = true, but?: string): BlockLine[] {
  const disposition = a.ruled ? " (ruled on by a person)" : r.underRuling.some((x) => x.finding === a.id) ? " (under your earlier ruling, below)" : "";
  const yours = a.answers.length ? ` (tests your answer${a.answers.length === 1 ? "" : "s"} ${a.answers.join(", ")})` : "";
  const on = a.by === "records" && a.rowIds.some((id) => r.madeEvents?.rowIds.includes(id)) ? " (some of its rows are events Greenware made)" : (a.by && BY[a.by]) || "";
  return [
    line(`${but || weakly(a) ? "" : `${MARK[a.status]} `}${a.id}${a.statement ? ` ${a.statement}` : ""}: ${SAID[a.status]}${on}${but ? `. Check it: ${but}` : ""}${yours}${disposition}`, but || weakly(a) ? "warn" : CHECK[a.status]),
    ...(evidence ? [line(a.evidence, "info", 1)] : []),
    ...(a.assumptions ?? []).map((t) => line(`simulated Clay assumed: ${t}`, "info", 1)),
    ...(a.status === "failed" && a.fix ? [line(`fix: ${a.fix}`, "info", 1)] : []),
  ];
}

/** A reason that says the person agreed. It takes no mark away: what they said at Gate A stands right under it. */
const AGREED = /\b(?:you|your|yours|agreed|approved|sign(?:ed|s)?[ -]?off|gate a|consent\w*|okayed|confirmed)\b/i;

/** A step's name for a person: on one line, and cut only where it says so. */
const called = (name: string) => { const all = [...plainLine(name).replace(/["\u201c\u201d]/g, "'").replace(/\s+/g, " ").trim()]; return `"${all.length > 100 ? `${all.slice(0, 100).join("").trimEnd()}…` : all.join("")}"`; };
const listed = (steps: readonly { name: string }[]) => { const names = steps.map((s) => called(s.name)); return [...new Set(names)].map((x) => { const n = names.filter((y) => y === x).length; return n > 1 ? `${x} (${n} steps)` : x; }).join(", "); };
const UNMATCHED = "gw couldn't match this step to the plan";
/** A planned step's sentence beside many others. All of it stands in the details. */
const SHORT = 200;
const shortly = (s: string) => { const all = [...oneLine(s)]; return all.length > SHORT ? `${all.slice(0, SHORT).join("").trimEnd()} …` : s; };
const typeOf = (type: string | null) => (type ? type.replace(/[_-]+/g, " ").trim().toLowerCase().replace(/^(code|delay|map|merge|repeat|loop|tool)$/, "$1 step") : "step of no known type").replace(/^(?=[aeiou])/, "an ").replace(/^(?!an )/, "a ");

/**
 * How the draft differs from the plan a person approved, by weight. plan-match.ts decides which steps are the same and
 * what differs; here each difference gets its place, and every one is marked. First, steps nobody approved that send,
 * write or can't be judged; approved steps that now do something else, or with other numbers, or that something no longer
 * stands before; and approved steps that aren't built, one line for each that acts or asks for a person. All other steps
 * that weren't built or were added share one line. None is called harmless, and what wasn't compared is said at the end.
 * Build's reason is shown and never decides.
 */
function againstPlan(x: GateBFacts, differences: readonly string[]): { first: BlockLine[]; rest: BlockLine[]; above: ReadonlySet<string>; match: StepMatch | null } {
  const { report: r } = x;
  const own = ownSaves(r);
  const above = new Set<string>();
  const says = (reason: string | undefined) => (reason?.trim() ? `Build says: ${words(reason)}` : "Build gave no reason");
  let quotedYet = false;
  /** What they said at Gate A: whole the first time a reason leans on it, or at the end. */
  const theirs = (indent: number): BlockLine[] => {
    if (!r.gateAComments.length) return [said(line(r.onlyYesAtA ? "What you wrote at Gate A only says yes, or that there are no past results" : "You left no comment at Gate A", "info", indent))];
    if (quotedYet) return [line("Your own words at Gate A stand above", "info", indent)];
    quotedYet = true;
    return r.gateAComments.map((c) => said(line(`Your own words at Gate A (${c.decision} ${c.at.slice(0, 10)}): ${words(c.text)}${c.advice ? `. ${ADVISED}: ${words(c.advice)}` : ""}`, "info", indent)));
  };
  const under = (reason: string | undefined, indent = 1) => (AGREED.test(reason ?? "") ? theirs(indent) : []);
  const match = x.planned && x.built ? matchSteps(x.planned, x.built) : null;
  const reasons = reasonsIn(differences, match ? x.planned! : [], match ? x.built!.steps : []);
  const does = (b: BuiltStep) => (b.does === "nothing" ? "sends and writes nothing" : b.why || "does something Greenware couldn't read");
  const mark = (steps: readonly BuiltStep[], text: string) => { for (const b of steps) above.add(b.id); return line(text, "warn"); };
  const theirWords = (p: PlannedStep) => (p.says ? ` The plan's words: ${words(p.says)}.` : ` ${UNMATCHED}.`);
  // A save that no list has was run by a test as it is now.
  const quietSave = (b: BuiltStep) => b.does === "saves" && (own.some((s) => s.id === b.id) || !(r.draftSteps?.steps ?? []).some((s) => s.id === b.id));

  const added = match?.added ?? [];
  const others = added.filter((b) => b.does === "nothing" || quietSave(b));
  const news = added.filter((b) => !others.includes(b));
  // One that Clay didn't show, and whose record doesn't say either, has nothing of its own to tell.
  const blind = news.filter((b) => !b.why);
  const seen = news.filter((b) => b.why).sort((a, b) => Number(a.does === "unknown") - Number(b.does === "unknown"));
  const unplanned = seen.map((b): [BuiltStep, BlockLine] => [b, mark([b], `Not in the plan you approved: ${called(b.name)}. It ${does(b)}. ${says(reasons.of("added", b.key))}`)]);

  const changed = (match?.changed ?? []).map((c) => mark([c.step], `Not as you approved it: ${called(c.plan.name)}. Planned: ${c.planned}. Built: ${c.built}. It ${does(c.step)}.${theirWords(c.plan)} ${reasons.of("retyped", c.plan.key) ? says(reasons.of("retyped", c.plan.key)) : "Build recorded nothing about it"}`));
  const twice = (match?.twice ?? []).map((t) => mark(t.steps, `${t.planned > 1 ? `The plan has ${t.planned} steps named ${called(t.name)}` : `The draft has ${t.steps.length} steps named ${called(t.name)}, and the plan has one`}, so Greenware can't tell which is which. ${t.steps.length ? `In the draft: ${[...new Set(t.steps.map((b) => `it ${does(b)}`))].map((w, i) => (i ? w.replace(/^it /, "one ") : t.steps.length > 1 ? w.replace(/^it /, "one ") : w)).join("; ")}` : "The draft has none"}`));
  const pairs = (match?.pairs ?? []).filter((p) => !match!.changed.some((c) => c.step.id === p.step.id));
  const unnamed = pairs.filter((p) => p.unnamed.length).map((p) => mark([p.step], `The plan doesn't name what ${called(p.plan.name)} uses: ${p.unnamed.join(", ")}. It ${does(p.step)}.${theirWords(p.plan)} Check that this is what you approved`));
  const unclear = pairs.flatMap((p) => { const at = p.places.filter((y) => y.is === "unclear"); return at.length ? [mark([p.step], `Check where ${called(p.plan.name)} goes: ${at.map((y) => `the plan says ${y.planned}, and the draft's ${y.key} is ${y.value}`).join("; ")}. Greenware can't tell whether that is the same.${stop(theirWords(p.plan))}`)] : []; });
  const moved = match?.moved === null ? [line("Greenware can't read how the draft's steps are connected, so it can't tell whether what you approved still stands before the steps that send or write", "warn")]
    : (match?.moved ?? []).flatMap((m) => [
      ...(m.past.length ? [mark([m.step], `Not where you approved it: ${called(m.step.name)}. The plan put ${listed(m.past)} before it, and the draft can get to it without. It ${does(m.step)}`)] : []),
      ...(m.route.length ? [mark([m.step], `Not where you approved it: ${called(m.step.name)} is on another route of ${listed(m.route)} than the plan put it on. It ${does(m.step)}`)] : []),
    ]);
  for (const s of r.draftSteps?.off ?? []) if (!s.inside) above.add(s.id);

  // A plan with two of a name says which one is missing no better than it says which one was built.
  const dropped = [...(match?.dropped ?? [])].sort((a, b) => weightOf(a) - weightOf(b));
  const heavy = dropped.filter((p) => weightOf(p) < 3);
  const gone = dropped.filter((p) => weightOf(p) === 3);
  const reasonOf = (p: PlannedStep) => reasons.of("dropped", p.key);
  const notBuilt = (p: PlannedStep) => [line(`Not built, though you approved it: ${called(p.name)}.${theirWords(p)} ${says(reasonOf(p))}`, "warn"), ...under(reasonOf(p))];
  const both = [
    ...(gone.length ? [`${plural(gone.length, "step")} ${gone.length === 1 ? "isn't" : "aren't"} built (${listed(gone)})`] : []),
    ...(others.length ? [`${plural(others.length, "step")} ${others.length === 1 ? "was" : "were"} added (${listed(others)})`] : []),
  ];
  const withNumbers = (b: BuiltStep) => `${called(b.name)}, ${typeOf(b.type)}${b.numbers?.length ? ` with ${[...new Set(b.numbers.map(wordOf))].join(", ")}` : ""}${b.does === "saves" ? " that saves to Clay's own Audiences" : ""}`;
  const addedWhy = [...new Set(others.map((b) => reasons.of("added", b.key) ?? ""))];
  /** One mark for many steps has each step's own words under it, or further down when they would push the verdict off the first page. */
  const below = (n: number) => (n > 2 ? ". Each is below, against the plan" : "");
  const numbered = (match?.pairs ?? []).filter((p) => odd(p.numbers));
  const theNumbers = (p: (typeof numbered)[number]) => `${numberWords(p.numbers!)}.${stop(theirWords(p.plan))}`;
  // A planned number that the draft doesn't have stands by itself, before settings the plan says nothing of.
  const lost = numbered.filter((p) => p.numbers!.missing.length);
  const [apart, shared] = lost.length > 2 ? [[], [...lost, ...numbered.filter((p) => !lost.includes(p))]] : [lost, numbered.filter((p) => !lost.includes(p))];
  const inOne = (ps: typeof numbered) => { const gone = ps.filter((p) => p.numbers!.missing.length); return gone.length && gone.length < ps.length ? `a planned number isn't in ${listed(gone.map((p) => p.plan))}; others to check are in ${listed(ps.filter((p) => !gone.includes(p)).map((p) => p.plan))}` : `${gone.length ? "a planned number isn't in " : ""}${listed(ps.map((p) => p.plan))}`; };
  const numbersOf = (indent: number) => shared.map((p) => said(line(`${called(p.plan.name)}: ${theNumbers(p)}`, "info", indent)));
  const numbers = [
    ...apart.map((p) => mark([p.step], `Check the numbers of ${called(p.plan.name)}. ${theNumbers(p)}`)),
    ...(shared.length > 1
      ? [mark(shared.map((p) => p.step), `Check the numbers of ${shared.length} steps against the plan: ${inOne(shared)}${below(shared.length)}`), ...(below(shared.length) ? [] : numbersOf(1))]
      : shared.map((p) => mark([p.step], `Check the numbers of ${called(p.plan.name)}. ${theNumbers(p)}`))),
  ];
  const goneWhy = (indent: number) => gone.flatMap((p) => [said(line(`${indent ? "" : "Not built: "}${called(p.name)}: ${p.says ? `the plan says ${words(shortly(p.says))}` : UNMATCHED}. ${says(reasonOf(p))}`, "info", indent)), ...under(reasonOf(p), indent + 1)]);
  const starts = startsOf(x);
  const first = [
    ...unplanned.filter(([b]) => b.does !== "unknown").map((u) => u[1]),
    ...startsFirst(starts), ...changed, ...numbers, ...unnamed, ...twice,
    ...unplanned.filter(([b]) => b.does === "unknown").map((u) => u[1]),
    ...(blind.length ? [mark(blind, `Not in the plan you approved, and Greenware couldn't read what ${blind.length === 1 ? "it does" : "they do"}: ${listed(blind)}`), ...blind.map((b) => said(line(`${called(b.name)}: ${says(reasons.of("added", b.key))}`, "info", 1)))] : []),
    ...taken(x.suppression ?? []),
    ...moved,
    ...heavy.filter((p) => !weightOf(p)).flatMap(notBuilt),
    ...unclear,
    ...heavy.filter((p) => weightOf(p)).flatMap(notBuilt),
    // Without the plan's steps or the draft's nothing can be matched, and one line says so for all of them.
    ...(!match && !x.missing?.length && reasons.stray.length ? [line(`Greenware can't compare the draft with the plan you approved. Build recorded ${plural(reasons.stray.length, "difference")} in its steps${x.ref ? `: gw show ${x.ref} --details` : ", in the details"}`, "warn")] : []),
    ...(match ? reasons.stray : []).map((d) => line(`Build recorded a difference that Greenware can't match with the plan and the draft: ${d}`, "warn")),
    ...(both.length ? [mark(others, `Changed from the plan you approved: ${both.join(", and ")}${below(gone.length)}`), ...(below(gone.length) ? [] : goneWhy(1))] : []),
  ];
  const unread = (match?.pairs ?? []).filter((p) => !p.numbers).length;
  const rest = [
    ...(shared.length > 1 && below(shared.length) ? [line("Numbers to check:"), ...numbersOf(1)] : []),
    ...(both.length && below(gone.length) ? goneWhy(0) : []),
    // Each is named in the marked line at the top. What it is and why it is there stands here, so the verdict stays on the first page.
    ...addedWhy.flatMap((why) => [said(line(`Added: ${others.filter((b) => (reasons.of("added", b.key) ?? "") === why).map(withNumbers).join("; ")}. ${says(why)}`)), ...under(why)]),
    ...(own.length ? [said(line(`Writes to real records in Clay's own Audiences: ${quoted(own.map((s) => s.name))}. ${own.length === 1 ? "No test ran that write" : "No test ran those writes"}`))] : []),
    ...(match && reasons.edges.length ? [line(`${plural(reasons.edges.length, "other difference")} in how steps are connected${x.ref ? `: gw show ${x.ref} --details` : ""}`)] : []),
    ...(match ? [line(`Greenware compared what starts the play (${starts ? "its type, its audience or signal, and how often it runs" : "nothing, because it can't read that in the plan"}), and of each step with a name in both: its type, action, app and place, what stands before it, and its fixed number, where its settings hold one and the plan's sentence names one${unread ? `. Not the places and numbers of ${plural(unread, "step")}, whose settings Clay didn't show` : ""}`, unread ? "warn" : "info"),
      line("It didn't compare a condition's rule, code, the text of a message or a prompt, any other setting, the day and hour of a schedule, or which record or field is sent or saved. Read those in Clay")] : []),
    ...(dropped.length && !quotedYet && !dropped.some((p) => AGREED.test(reasonOf(p) ?? "")) ? theirs(0) : []),
  ];
  return { first, rest, above, match };
}

/** Whose word it is that the draft stays as it is after a person's ruling. */
const whoKept = (k: { by: "build" | "person"; reason?: string }) =>
  k.by === "person" ? "You kept the draft as it is" : k.reason ? `Build's reason: "${k.reason}" (Build says so; nothing has checked it)` : "Build gave no reason";

function risksAtB(x: GateBFacts, questioned: ReadonlyMap<string, string>): BlockLine[] {
  const { report: r } = x;
  const weight = (a: GateBAssertion) => ["failed", "unverified", "step_tested", "passed"].indexOf(a.status);
  // What isn't proven, each marked, then the passes that nothing anybody can vouch for confirmed: one mark for each reason why not.
  const open = r.assertions.filter((a) => a.status === "failed" || a.status === "unverified").sort((a, b) => weight(a) - weight(b));
  const weak = r.assertions.filter((a) => a.status === "step_tested" || (weakly(a) && !questioned.has(a.id)));
  const cause = (a: GateBAssertion) => (a.status === "step_tested" ? "step_test" : a.by === undefined || a.assumptions?.length ? "assumed" : a.by);
  const causes = [...new Set(weak.map(cause))];
  const lost = r.assertions.filter((a) => a.by === "unread");
  const reason = (a: GateBAssertion) => stop(a.unread ?? "an older Greenware didn't keep it");
  const same = open.length > 1 && new Set(open.map((a) => a.evidence)).size === 1 ? open[0]!.evidence : null;
  const audit = [...(r.audit?.findings ?? [])].sort((a, b) => ["blocker", "needs_human"].indexOf(b.severity) - ["blocker", "needs_human"].indexOf(a.severity));
  return [
    ...open.flatMap((a) => checkLines(r, a, !same, questioned.get(a.id))),
    ...(same ? [line(`For all ${open.length}: ${same}`)] : []),
    ...causes.flatMap((why) => {
      const of = weak.filter((a) => cause(a) === why);
      if (of.length === 1) return checkLines(r, of[0]!);
      const but = BY[why as Proof] ?? "";
      return [line(`${of.map((a) => a.id).join(", ")}: ${SAID[of[0]!.status]}${but.replace("what it rests", "what each rests").replace("that step alone", "one step alone")}`, "warn"), ...of.flatMap((a) => checkLines(r, a)).map((l) => ({ ...l, text: l.text.replace(but, () => ""), severity: "info" as const, indent: (l.indent ?? 0) + 1 }))];
    }),
    ...[...new Set(lost.map(reason))].map((why) => { const of = lost.filter((a) => reason(a) === why).map((a) => a.id); return line(`What ${of.join(", ")} ${of.length === 1 ? "rests" : "rest"} on: ${why}. To have ${of.length === 1 ? "it" : "them"} checked again before you publish, reject Gate B with --to verify (an older play may run Build again first)`, "info", 1); }),
    ...r.assertions.filter((a) => questioned.has(a.id) && a.status === "passed").flatMap((a) => checkLines(r, a, true, questioned.get(a.id))),
    ...audit.map((f) => line(`Audit ${f.id} ${f.severity === "needs_human" ? "needs you" : f.severity} (${f.area}): ${stop(f.finding)}${f.fix ? `. Its advice: ${f.fix}` : ""}`, f.severity === "blocker" ? "bad" : f.severity === "needs_human" || LAW.test(`${f.finding} ${f.fix ?? ""}`) ? "warn" : "info")),
    ...(r.coverage?.holdoutsDecision ? [line(`${r.coverage.holdoutsDecision} (holdout ${r.coverage.excusedHoldoutIds.join(", ")} not passed)`, "warn")] : []),
    ...(r.coverage?.notChecked ? [line(notCheckedLine(r.coverage.notChecked), "warn")] : []),
    ...r.accepted.map((a) => line(`accepted by a person: ${a.text}`, "warn")),
    ...r.underRuling.flatMap((a) => [line(`${a.finding} didn't stop the play: ${a.text}`, "warn"), line(`under your earlier ruling ${a.ruling}`, "warn", 1)]),
    ...(r.ruledUnchanged ?? []).flatMap((a) => [
      line(`you ruled on this, the draft wasn't changed for it, and a later Audit didn't raise it again: ${a.text}`, "warn"),
      line(whoKept(a), "warn", 1),
    ]),
    ...r.sentToBuild.flatMap((a) => [
      line(`sent to Build on a person's ruling, not confirmed fixed by a later passing run: ${a.text}`, "warn"),
      ...(a.kept ? [line(`The draft wasn't changed for it. ${whoKept(a.kept)}`, "warn", 1)] : []),
    ]),
    ...taken(x.owed), ...lostRest(x), ...taken(x.repsChanged), ...(x.trusts ? [line(x.trusts, "warn")] : []), ...taken(x.later),
  ];
}

/**
 * What approving takes. What makes each needed is marked where it stands above, so here it has no mark of its own.
 * While a value is missing no flag is enough: that comes first, marked, with the commands that do work.
 */
function answersAtB(x: Pick<GateBFacts, "report" | "siblings" | "todos" | "isFunction" | "refusal" | "undecided">, holds: boolean): BlockLine[] {
  const r = x.report;
  const c = r.coverage;
  // What the approval would sign for (consents.ts), the same list the question at a terminal names.
  const signs = consentsAtB({
    failed: c?.requiresFailedAcceptance ? c.failedIds : [], unverified: c?.requiresAcceptance ? acceptanceIds(c) : [],
    standing: c?.holdoutsDecision ? { ids: c.excusedHoldoutIds, line: c.holdoutsDecision } : null, noStandards: !!r.standards && !r.standards.applied.length,
    siblings: x.siblings ?? [], todos: x.todos ?? [], lists: x.undecided ?? [], off: x.isFunction ? [] : r.draftSteps?.off ?? [],
  }, "all");
  const ids = (field: Consent["in"]) => signs.filter((s) => s.in === field).map((s) => s.id);
  const [failed, unverified, siblings, todos] = [ids("acceptFailed"), ids("acceptUnverified"), ids("acknowledgedLive"), ids("acknowledgedTodos")];
  const also = signs.filter((s) => s.in === "holdoutsDecision" || s.in === "staysOff");
  const lines: BlockLine[] = [];
  if (failed.length) lines.push(line(`Your yes to publishing with ${failed.join(", ")} failed (${failed.length} of ${c!.total}): ${readyFlag("--accept-failed", failed).trim()}`));
  if (c && unverified.length) lines.push(line(`Your yes to publishing anyway, although ${acceptanceWhy(c).join("; ")}: ${readyFlag("--accept-unverified", unverified).trim()}`));
  if (siblings.length) lines.push(line(`Your yes to keeping ${siblings.length === 1 ? "the other workflow" : "the other workflows"} live too: ${siblings.map((id) => `--ack-live ${/^[\w-]+$/.test(id) ? id : "<its id in Clay>"}`).join(" ")}`));
  if (r.standards && ids("acknowledgedNoStandards").length) lines.push(line(`Your yes to publishing with no client rules checked: ${r.standards.total ? `none of the client's ${r.standards.total} applies` : "none are written down"} (--ack-no-standards)`));
  if (holds || todos.length) lines.push(line(`The to-dos above that hold the publish: do them, or name each with --ack-todo${todos.length ? ` (${todos.join(", ")})` : ""}`));
  const flags = lines.map((l) => said({ ...l, indent: 1 }));
  const many = lines.length === 1 ? "this" : `these ${lines.length}`;
  // No flag of its own: a yes covers it, and only for the lists as they are now (gates.ts readGate).
  const covers = signs.filter((s) => s.in === "savedLists").map((s) => said(line(s.text, "warn")));
  if (x.refusal) {
    return [
      said(line(`Gate B can't be approved yet, whatever flags you add: ${x.refusal.why}`, "bad")),
      ...x.refusal.ways.map((w) => said(line(`${w.does}: ${w.command}`, "info", 1))),
      ...(lines.length ? [line(`Once that is settled, approving this draft would need ${many} from you too. A new draft is tested first, and may need others:`), ...flags] : []),
      ...covers,
    ];
  }
  return [...(lines.length ? [line(`Gate B needs ${many} from you:`), ...flags] : [line("Gate B needs nothing from you but your approval.")]), ...(also.length ? [line("Approving also accepts:"), ...also.map((s) => said(line(s.text, "info", 1)))] : []), ...covers];
}

/** What the person asked to have changed, and under each what became of the draft. gw doesn't judge whether that answers it, so an agent says both. */
const requested = (x: GateBFacts): BlockLine[] => taken(keptDraftLines(x.report.keptDraft, x.ref || "<client>/<play>")).map((l) => (l.severity === "info" ? said(l) : l));

function blockB(x: GateBFacts): GateBlock {
  const { report: r } = x;
  const kept = keptDraftShort(r.keptDraft);
  const outside = letsOut(r).map((s) => s.name);
  const questioned = new Map(r.assertions.flatMap((a) => { const why = doubts(a, outside); return why ? [[a.id, why] as const] : []; }));
  const differences = r.planGraph?.differences ?? [];
  const against = againstPlan(x, differences);
  const passed = r.assertions.filter((a) => a.status === "passed" && !questioned.has(a.id) && !weakly(a));
  const live = r.publishesSnapshotId || r.goLive || r.draftSteps;
  const details: GateSection[] = [
      ...wholeIdea(x),
      ...section("checks", "Checks that passed", [
        ...passed.flatMap((a) => checkLines(r, a)),
        ...(r.assertions.some((a) => a.kind || a.rowIds.length) ? r.assertions.map((a) => line(`${a.id}${a.kind ? ` [${a.kind}]` : ""}${a.rowIds.length ? ` [rows: ${a.rowIds.join(", ")}]` : ""}`, "dim")) : []),
      ]),
      ...section("live", "What goes live, setting by setting", [
        ...(r.publishesSnapshotId ? [line(`Approving publishes snapshot ${r.publishesSnapshotId}${r.goLive?.edits.length ? " with golive.md's edits, which Publish applies" : ""}. Sequences that are still drafts are never launched`)] : []),
        ...(r.goLive ? taken(goLiveLines(r.goLive).map((text) => ({ text }))) : []),
        ...(r.draftSteps?.steps ?? []).filter((s) => s.audiences).map((s) => line(stepLine(r.draftSteps!, s))),
      ]),
      ...section("expected", "What the plan says of its counts, in its own words (not compared with what was built)", [...(x.people ?? []), ...(x.sources ?? [])].filter((p) => claims(p.expected)).map((p) => line(`${p.name}: ${words(p.expected)}`))),
      ...allOthers(x),
      ...section("signals", "Signals, approved at Gate A", x.signals.map((s) => line(s))),
      ...section("graph", "The plan's steps against the draft's", r.planGraph ? [
        line(differences.length ? `${plural(differences.length, "recorded difference")} Build made on purpose` : "the draft builds the approved graph"),
        ...differences.map((d) => line(`Δ ${d}`)),
        ...(against.match?.dropped ?? []).filter((p) => p.says && shortly(p.says) !== p.says).map((p) => line(`All the plan says of ${called(p.name)}, which isn't built: ${p.says}`)),
      ] : []),
      ...section("fields", "What each step sends or saves, as the draft says it (not compared with the plan)", (x.built?.steps ?? []).filter((b) => b.does !== "nothing" && b.holds?.length).map((b) => line(`${called(b.name)} ${b.does === "saves" ? "saves" : "sends"}: ${b.holds!.join("; ")}`))),
      ...firstReading(x.reading),
      ...section("said", "What you said at Gate A, word for word (check the draft does it)", r.gateAComments.length ? [
        ...r.gateAComments.flatMap((c) => [
          line(`${c.decision}${c.asIs ? " as is" : ""} ${c.at.slice(0, 10)}: "${c.text}"${c.advice ? ` · ${ADVISED}: "${c.advice}"` : ""}`),
          line(c.testedBy.length ? `${c.testedBy.join(", ")} test${c.testedBy.length === 1 ? "s" : ""} your answers in it; no check tests anything else in it` : "no check tests it", "info", 1),
        ]),
        ...(r.builtSteps.length ? [line(`What was built, to compare: ${r.builtSteps.join(" · ")}`)] : []),
      ] : []),
      ...section("record", "Client rules and rulings", [
        ...(r.standards?.applied.length ? [line(`Client standards: ${r.standards.applied.length} of ${r.standards.total} apply (${r.standards.applied.join(", ")})`)] : []),
        ...r.fixed.map((a) => line(`fixed on a person's ruling, confirmed by a later passing run: ${a.text}`, "good")),
        ...(r.otherRulings ? [line(`${plural(r.otherRulings, "earlier ruling")} on other drafts of this play ${r.otherRulings === 1 ? "is" : "are"} not carried to this snapshot`, "dim")] : []),
      ]),
  ];
  const doors = r.goLive?.doors.filter((d) => d.door === "one-way").length ?? 0;
  const on = goesOn(r).map((s) => s.name);
  const yes = on.length ? `Can't be taken back once live: what ${quotedOnce(on)} ${on.length === 1 ? "sends or writes" : "send or write"}`
    : r.draftSteps?.off?.length && r.draftSteps.idle?.length === 0 ? "Nothing will be sent or written after publishing"
    : doors ? `Can't be undone once live: ${plural(doors, "change")} at go-live`
    : r.goLive && !r.goLive.edits.length && !r.goLive.problem && !x.goLive.missing ? "Nothing changes at go-live: the tested draft goes live as it is" : null;
  return {
    gate: "B",
    title: plainLine(`Gate B · ${x.ref}`),
    where: x.where ? whereLine(x.where) : line("", "dim"),
    sections: [
      ...section("first", "READ THIS FIRST", [...requested(x), ...unreadLedger(x), ...lostFirst(x), ...(x.replan ? [line(x.replan, "bad")] : []), ...(x.unaudited ? [line(x.unaudited, "bad")] : []), ...(x.ownerMoved ? [line(x.ownerMoved, "bad")] : []), ...(x.leftOwner ?? []).map((l) => line(l, "bad")), ...newer({ moved: x.decided }), ...unshown(x), ...against.first]),
      ...section("verdict", "VERDICT", verdict(x)),
      ...section("does", "DOES", doesAtB(x)),
      ...section("acts", "WHEN YOU APPROVE, THIS GOES LIVE", live ? actsAtB(x, against.above, against.match) : []),
      ...section("rest", "THE REST OF THE DRAFT, AGAINST THE PLAN", against.rest),
      ...section("who", "WHO", whoAtB(x)),
      ...section("risks", "COULD GO WRONG", [...newer(x), ...risksAtB(x, questioned), ...otherPlays(x)]),
      ...section("cost", "COST", costAtB(x)),
      ...section("answer", "YOUR ANSWER", answersAtB(x, x.owed.some((l) => /approve with --ack-todo/.test(l.text)))),
      ...more(x.ref, details),
    ],
    details,
    ...(yes ? { yes: plainLine(yes) } : {}),
    ...(x.refusal ? { besideFirst: plainLine(`can't be approved yet: ${x.refusal.short}`) } : {}),
    // The first line of the verdict stands beside the prompt already, and says when nothing was confirmed.
    ...besides([...(kept ? [kept] : []), ...(x.ownerMoved ? ["who owns a record is read from another field now"] : []), ...(x.leftOwner?.length ? ["a rep task can go to an owner who left"] : []), ...(x.movedShort ?? []), ...(x.got?.short ? [x.got.short] : []), ...(r.confirmed ? confirmedInShort(r.confirmed).filter((l) => l !== NOTHING) : [])], x.notLeftOutShort),
    ...(r.confirmed && earlierInShort(r.confirmed).length ? { besideWhole: earlierInShort(r.confirmed).map(plainLine) } : {}),
  };
}

export type GateFacts = GateAFacts | GateBFacts;

/** Facts in, block out. Reads nothing. */
export const buildGateBlock = (x: GateFacts): GateBlock => (x.gate === "A" ? blockA(x) : blockB(x));

// ---------------------------------------------------------------------------------------------------------------------
// Reading a play

function whereOf(f: Factory, play: PlayState): GateAFacts["where"] {
  const c = loadClient(f, play.client);
  return { simulated: f.config.clay !== "live", workspace: c.clayWorkspaceId ?? null, ...(c.clayWorkspaceName ? { name: c.clayWorkspaceName } : {}), confirmed: !!c.clayWorkspaceConfirmed };
}

const signalPrices = (f: Factory, play: PlayState, gate: "A" | "B") => creditLines(f, play, gate).filter((l) => /^signal:/.test(l));
function ownersAtB(f: Factory, play: PlayState): ReviewLine[] {
  const unseen = ownerUnseenLine(f, play);
  const companies = companiesGivenLine(f, play);
  return [...(unseen ? [{ text: unseen, tone: "warn" as const }] : []), ...(companies ? [companies] : [])];
}
const planOf = (dir: string) => (existsSync(join(dir, "plan.md")) ? readFileSync(join(dir, "plan.md"), "utf8") : null);

/** Guesses and inferences of requirements.json. One a person is asked about is a question, and stands there. */
function takenAs(file: RequirementsFile | null, status: "guess" | "inferred", asked: ReadonlySet<string>): Guess[] {
  const titles = new Map(file?.decisions.map((d) => [d.id, d.title]));
  return (file?.requirements ?? []).filter((r) => r.status === status && !asked.has(r.key)).map((r) => ({ key: r.key, need: r.need, taken: r.answer.trim() || r.recommendation.trim() || "nothing was written down", decides: r.decisions.flatMap((d) => titles.get(d) ?? []) }));
}

function readPlanSends(f: Factory, play: PlayState): PlanSends | null {
  if (play.deliverable !== "workflow") return null;
  const dir = playDir(f, play);
  const plan = planOf(dir);
  if (plan === null) return null;
  let todos: { key: string; what: string; connection?: string }[] = [];
  try {
    todos = loadPrereqs(dir)?.external ?? [];
  } catch {
    // gateACreates says that prereqs.json can't be read
  }
  const declared = declaredSends(dir);
  return byDeclaration(plan, planSends({ plan, told: new Set(declared === "unknown" ? [] : declared.filter((d) => d.gets && d.declares).map((d) => d.step)), todos, switches: declaredWriteSwitches(dir), functions: catalogNames(dir), harmless: settledReuse(f, play), twin: f.config.clay !== "live" }), declared);
}

/** What starts the plan and which steps it has, by its own declarations: the trigger steps, prereqs.json and the graph's table. */
function planShape(dir: string): PlanShape | null {
  const plan = planOf(dir);
  if (plan === null) return null;
  const items = primitiveNodes(plan).map((x) => oneLine(x.text));
  const starts = items.filter((x) => /^\W*trigger\b/i.test(x)).map((x) => x.replace(/^\W*trigger[*_`]*\s*:?\s*/i, "").replace(/`/g, ""));
  let declared: { name: string; type: string }[] = [];
  try {
    declared = loadPrereqs(dir)?.triggers ?? [];
  } catch {
    // gateACreates says that prereqs.json can't be read
  }
  starts.push(...declared.filter((t) => !starts.some((x) => x.includes(t.type))).map((t) => `${t.type} ("${t.name}")`));
  return { starts, steps: (parsePlanNodeTable(plan)?.nodes ?? []).filter((x) => !/trigger/i.test(x.type ?? "")).map((x) => oneLine(x.name)) };
}

/** The plan's own source that a trigger's audience is, by its id or its name. Any other audience has none, also when both have only one. */
const cutOf = (a: LiveAudience, counts: readonly CutCount[]): CutCount | undefined =>
  counts.find((c) => c.role === "source" && (c.name === a.audienceId || c.name === a.plan?.name || c.name === a.name));

/**
 * Who enters: each audience a trigger of the draft runs on, as Clay counted it, with what the plan expected when it is one
 * of the plan's. Where no such count is on record, the plan's source audiences as they were last counted.
 */
function peopleOf(dir: string, counts: readonly CutCount[]): NonNullable<GateBFacts["people"]> {
  const sources = counts.filter((c) => c.role === "source");
  const again = loadCounts(dir)?.again;
  /** Gate B's own count of the plan's audience, the one its approval keeps. */
  const counted = (c: CutCount | undefined) => (c && again && !again.failed && !c.error ? c.dsl : null);
  const live = recordedAudiences(dir);
  const run = live?.at === "gate_b" ? live.audiences : [];
  if (!run.length) return sources.map((c) => ({ name: c.name, kind: c.entityType, now: c.error ? null : c.dsl, expected: c.expected, planned: true as const, ...(counted(c) === null ? { last: true as const } : {}) }));
  return [...new Map(run.map((a) => [a.audienceId, a])).values()].map((a) => {
    const cut = cutOf(a, counts);
    const own = counted(cut);
    return { name: a.name === null ? a.audienceId : `"${a.name}"`, kind: a.entityType, now: own === null || a.count === null ? own ?? a.count : Math.max(own, a.count), expected: cut?.expected ?? "", id: a.audienceId };
  });
}

/** The plan's sources that no trigger runs on, where one does: who qualifies there is counted, and it isn't who enters. */
function otherSources(dir: string, counts: readonly CutCount[]): NonNullable<GateBFacts["sources"]> {
  const live = recordedAudiences(dir);
  const run = live?.at === "gate_b" ? live.audiences : [];
  if (!run.length) return [];
  const own = run.map((a) => cutOf(a, counts));
  return counts.filter((c) => c.role === "source" && !own.includes(c)).map((c) => ({ name: c.name, kind: c.entityType, now: c.error ? null : c.dsl, expected: c.expected }));
}

/** What starts the plan, by prereqs.json, its sentences and its audiences, and what starts the draft with golive.md's edits in. */
function startsFacts(f: Factory, play: PlayState, plan: string): { planned: PlannedStart[]; built: BuiltStart[] } {
  const dir = playDir(f, play);
  const snap = shownSnapshot(f, play);
  let prereqs: ReturnType<typeof loadPrereqs> = null;
  let setup: ReturnType<typeof loadSetup> = null;
  try {
    prereqs = loadPrereqs(dir);
    setup = loadSetup(f, play);
  } catch {
    // Without them the ids behind the plan's names aren't known, and the comparison says that it can't tell.
  }
  const valueOf = (key: string) => setup?.external.find((x) => x.key === key)?.value;
  const idOf = (name: string) => Object.entries(setup?.audiences ?? {}).filter(([key]) => key === name || /^(?:people|companies):(.*)$/s.exec(key)?.[1] === name).map(([, id]) => id);
  const sources = audienceTable(planSection(plan, "## Audiences")).rows.filter((r) => /^\W*source\b/i.test(r.role)).map((r) => {
    const name = r.audience.replace(/`/g, "").trim();
    const ids = rowAudienceIds(r);
    return { ids: ids.length ? ids : idOf(name), label: /\(([^()]+)\)\s*$/.exec(name)?.[1] ?? name };
  });
  const edits = goLiveEdits(f, play);
  const names = new Map([...Object.entries(setup?.audiences ?? {}).map(([name, id]) => [id, name] as const), ...(recordedAudiences(dir)?.audiences ?? []).flatMap((a) => (a.name ? [[a.audienceId, a.name] as const] : []))]);
  const known = [...sources, ...(prereqs?.signals ?? []).map((s) => ({ ids: [valueOf(s.key) ?? ""], label: s.name }))];
  return {
    planned: plannedStarts({
      declared: prereqs?.triggers ?? [], sentences: primitiveNodes(plan).map((x) => x.text).filter((x) => /^\W*trigger\b/i.test(x)), rows: (planRows(plan) ?? []).filter((r) => nodeKind(r.type) === "trigger").map((r) => r.name),
      sources, signals: (prereqs?.signals ?? []).map((s) => { const id = valueOf(s.key); return { ids: id ? [id] : [], label: s.name }; }),
    }),
    built: goLiveTriggers(snap, typeof edits === "string" ? [] : edits, signedTriggerNames(snap)).map(({ id, type, settings }): BuiltStart => {
      const { scheduleConfig, inputSchema: _, ...own } = settings;
      const batch = (settings.batchProcessing as { batchSize?: unknown } | null | undefined)?.batchSize;
      const on = triggerAudience(settings) ?? (typeof settings.signalId === "string" ? settings.signalId : null);
      const name = on && (names.get(on) ?? known.find((k) => k.ids.includes(on))?.label);
      return { id, name: snap?.planTriggers?.[id] ?? null, type, on: on ? { id: on, label: name ? `"${name}" (${on})` : on } : null, schedule: scheduleConfig ?? null, numbers: readings(own), ...(typeof batch === "number" ? { batch } : {}) };
    }),
  };
}

/** What each step saves, with the names of the fields this play made beside their ids. */
function withFieldNames(f: Factory, play: PlayState, built: BuiltSteps | null): BuiltSteps | null {
  let names = new Map<string, string>();
  try {
    names = new Map(Object.entries(loadSetup(f, play)?.fields ?? {}).map(([name, id]) => [id, name]));
  } catch {
    // The ids still say which field it is.
  }
  const named = (h: string) => h.replace(/^((?:found by )?)"([^"]+)"/, (all, lead: string, id: string) => (names.has(id) ? `${lead}"${names.get(id)!.replaceAll('"', "'")}" (${id})` : all));
  return built && { ...built, steps: built.steps.map((b) => (b.holds ? { ...b, holds: b.holds.map(named) } : b)) };
}

/** The numbers golive.md sets on each step: Gate A approved the one the draft is tested with and the one that goes live. */
function editedNumbers(f: Factory, play: PlayState): Map<string, Edited[]> {
  const edits = goLiveEdits(f, play);
  const out = new Map<string, Edited[]>();
  for (const e of typeof edits === "string" ? [] : edits) {
    const [from, to] = [e.from, e.to].map((x) => (typeof x === "number" || (typeof x === "string" && x.trim()) ? Number(x) : NaN)) as [number, number];
    if (e.target.kind === "node" && Number.isFinite(from) && Number.isFinite(to)) out.set(stepKey(e.target.name), [...(out.get(stepKey(e.target.name)) ?? []), { of: settingOf(e.path), from, to }]);
  }
  return out;
}

/**
 * What Gate B said it costs, once that approval stands. Its source is counted again after the approval, and by then the
 * figures would be others than the ones a person said yes to. Null before, and for an approval made before gw kept them.
 */
export function approvedCosts(f: Factory, play: PlayState): ApprovedCosts | null {
  if (play.stage !== "publish" && play.stage !== "document") return null;
  const a = loadApproval(f, play, "B");
  return a?.gate === "B" && a.decision === "approved" && !a.voided ? a.costs ?? null : null;
}

/** For the approval's own record. Not worth refusing an approval for: without it, later figures say that they were worked out again. */
export function costsToApprove(f: Factory, play: PlayState): ApprovedCosts | undefined {
  try {
    const x = costFactsOf(f, play);
    return ApprovedCosts.safeParse({ ...liveCosts(x), lines: costLinesFrom(x) }).data;
  } catch {
    return undefined;
  }
}

/** What a play costs once live, for a view or a stage that writes it down: the figures Gate B shows, or showed. */
export const liveCostsOf = (f: Factory, play: PlayState): LiveCosts => approvedCosts(f, play) ?? liveCosts(costFactsOf(f, play));

/**
 * The same in words, for a file that is read long after the gate: one record, one pass when it runs on a schedule, and a
 * month. `short` is for a reader outside the team: the figure, and what makes it "at least". Never throws: ops.md is
 * written when the workflow is live already, and then says what couldn't be read.
 */
export function liveCostLinesOf(f: Factory, play: PlayState): CostText[] {
  try {
    return approvedCosts(f, play)?.lines ?? costLinesFrom(costFactsOf(f, play));
  } catch (e) {
    const why = `Not known: ${cut((e as Error).message, 200)}`;
    return [{ text: why, short: why }];
  }
}

interface CostText { text: string; short: string }
function costLinesFrom(x: CostFacts): CostText[] {
  const said = (l: BlockLine) => ({ text: l.text, short: l.short ?? l.text });
  const { record, pass, month } = liveCosts(x);
  if (!record) return [said(line(`Not known, because ${UNTESTED}`))];
  return [
    said(costLine("One record: ", record, " a record", "", number, sentences([...record.atLeast, ...record.notes]), "info")),
    ...(!pass ? [] : "why" in pass ? [{ text: `One scheduled pass: not known, because ${pass.why}${pass.then ? `. ${pass.then}` : ""}`, short: `What one scheduled pass costs isn't known, because ${pass.why}` }]
      : [said(costLine("One scheduled pass: ", pass.cost, " a scheduled pass", pass.how, whole, sentences(pass.cost.atLeast), "info"))]),
    "why" in month ? { text: monthLine(x, record, month).text, short: `What a month costs isn't known, because ${month.why}` } : said(monthLine(x, record, month)),
  ];
}

function costFactsOf(f: Factory, play: PlayState): CostFacts {
  const dir = playDir(f, play);
  const plan = play.deliverable === "workflow" ? planOf(dir) : null;
  return {
    measured: measuredCredits(f, play), untested: untestedSteps(f, play), goLive: goLiveOf(f, play), isFunction: buildsFunction(play.deliverable),
    people: play.deliverable === "workflow" ? peopleOf(dir, readCutCounts(dir).cuts) : [], ...(plan && shownSnapshot(f, play) ? { starts: startsFacts(f, play, plan) } : {}),
  };
}

/** What Gate B says of each cost limit a person set that isn't known to be kept, from the same figures. */
export function costLimitLines(f: Factory, play: PlayState): string[] {
  const caps = capsOf(f, play);
  return caps.monthCaps?.length || caps.runCaps?.length ? limitLines(caps, liveCostsOf(f, play)).map((l) => l.text) : [];
}

/** What a segment, a search or a function does once approved: the engine's own question, without the files to read. */
const runsOf = (play: PlayState): string | null =>
  play.deliverable === "workflow" ? null : oneLine(play.statusMessage ?? "").replace(/^Gate [AB]:\s*/, "").replace(/\?\s*Review [^?]*?\.(?=\s|$)/, ".").replace(/^./, (c) => c.toUpperCase()) || null;

function goLiveOf(f: Factory, play: PlayState): GoLiveChanges {
  const plan = loadGoLive(playDir(f, play));
  if (!plan) return { changes: [], problem: null, missing: wasReviewed(f, play, GOLIVE_FILE) ? "gone" : "none" };
  return { changes: (plan?.edits ?? []).map(goLiveChange), problem: plan?.errors.length ? plan.errors.join("; ") : null };
}

/** The lines under a heading of a file the plan stage wrote. */
function partOf(dir: string, file: string, heading: string, title: string): { title: string; lines: string[] }[] {
  if (!existsSync(join(dir, file))) return [];
  const body = readFileSync(join(dir, file), "utf8").split(new RegExp(`^## ${heading}[ \\t]*\\r?$`, "m"))[1]?.split(/^## /m)[0] ?? "";
  const lines = body.split("\n").filter((l) => l.trim());
  return lines.length ? [{ title, lines }] : [];
}

/** The cost limits a person set, by what each is on. */
function capsOf(f: Factory, play: PlayState): Pick<GateBFacts, "monthCaps" | "runCaps"> {
  const caps = costCaps(f, play);
  const on = (per: "run" | "month") => caps.filter((c) => c.per === per).map(({ id, credits }) => ({ id, credits }));
  return { monthCaps: on("month"), runCaps: on("run") };
}

/** What the measured cost has nothing of. Without a reading of the draft, any change of a step at go-live but a limit may turn steps on. */
function untestedSteps(f: Factory, play: PlayState, draft = true): GateBFacts["untested"] {
  const edits = goLiveEdits(f, play);
  const turnsOn = typeof edits === "string" || edits.some((e) => e.target.kind === "node" && !goLiveChange(e).volume);
  const estimate = draftEstimate(f, play);
  const snap = shownSnapshot(f, play);
  const nodes = Object.values(snap?.draftNodes ?? {});
  const waterfall = nodes.some((n) => n.nodeType === "waterfall") && (true as const);
  // An older Build didn't look inside the functions, so none of them is known to have no waterfall.
  const { holds: inside, unsure } = snap?.waterfallsInFunctions ?? { holds: [], unsure: [...new Set(nodes.flatMap((n) => functionsIn(n.tools)))] };
  const unseen = !!snap && !snap.waterfallsInFunctions && unsure.length > 0;
  return { skipped: (typeof edits === "string" || !draft ? null : builtSteps(f, play)?.onlyLive) ?? (turnsOn ? null : []), estimate: estimate && { total: estimate.total, atLeast: estimate.atLeast || waterfall || inside.length + unsure.length > 0, ...(waterfall ? { waterfall } : {}), ...(inside.length ? { inside } : {}), ...(unsure.length ? { unsure } : {}), ...(unseen ? { unseen: { atLeast: estimate.atLeast || waterfall } } : {}) } };
}

/** What is newer than the plan in a few words each: `sincePlanLines` has them whole. */
function movedShort(f: Factory, play: PlayState, gate: "A" | "B"): string[] {
  const { decisions } = decidedSincePlan(f, play, gate);
  const keys = (only: boolean) => decisions.filter((d) => !!d.contractOnly === only).map((d) => d.key);
  const decided = (k: string[]) => `the client's ${k.length === 1 ? "decision" : "decisions"} ${k.join(", ")}`;
  const [late, unsure] = [keys(false), keys(true)];
  const audiences = gate === "B" ? planAudiencesSinceGateA(f, play) : [];
  return [
    ...(late.length ? [`not in this play: ${decided(late)}, which the plan was made without`] : []),
    ...(unsure.length ? [`maybe not in the contract: ${decided(unsure)}, new since Spec started`] : []),
    ...audiences.filter((x) => x.moved && x.atGateA !== null).map(audienceText),
    ...(audiences.some((x) => !x.counted) ? [`${audiences.some((x) => x.counted) ? "some of the plan's audiences" : "the plan's audiences"} aren't counted since Gate A`] : []),
  ];
}

/** What the review a screen prints was opened with (reviewGate): Gate A's list and Gate B's steps, read once with its hash. */
/** `planLines`: the most lines of the plan about a step that was meant to stop; for more, the block says where to read them. */
/** `map`: what that review said of the client's audience map, which its hash holds. */
/** `others`: false leaves out what changes without this play: the client's other plays, its decisions, the records its audiences hold, and its audience map (shown.ts keeps those by name). */
/** `draft`: false leaves out what the last reading of Clay says of the draft's steps, beside `steps` (shown.ts: Clay itself is asked about those). */
export interface Opened { list?: GateAList | null; steps?: DraftSteps; map?: MapAtGate; others?: boolean; planLines?: number; draft?: boolean }

export function gateFacts(f: Factory, play: PlayState, gate: "A" | "B", opened?: Opened | null): GateFacts {
  const dir = playDir(f, play);
  const ref = refString(play);
  const all = opened?.others !== false;
  const others = all ? overlapLines(f, play) : [];
  // At Gate B the draft exists already without a decision made since: that is the first thing to read there.
  const map = all ? opened?.map ?? audienceMapAtGate(f, play, gate) : null;
  const moved = !all ? {} : { ...(map?.lines.length ? { notLeftOut: map.lines } : {}), ...(map?.short.length ? { notLeftOutShort: map.short } : {}), movedShort: movedShort(f, play, gate), ...(gate === "B" ? { decided: decidedSinceLines(f, play, gate), moved: otherSinceLines(f, play, gate) } : { moved: sincePlanLines(f, play, gate) }) };
  if (gate === "B") {
    // Approved at Gate A by an older gw, and refused at Gate B: said before what was built.
    const replan = listedAfterGateA(f, play);
    const unaudited = play.stage === "gate_b" && !gateReplan(f, play) ? auditProblem(f, play) : null; // a new plan comes first, and is audited again
    const plan = readPlanSends(f, play);
    const estimated = creditEstimate(f, play);
    const cuts = readCutCounts(dir);
    const builds = play.deliverable === "workflow" || buildsFunction(play.deliverable);
    // One that isn't this play's own is named among the report's problems, and nothing is shown from it. A missing or damaged one is the first thing to read.
    const { snap } = builds ? readSnapshot(f, play) : { snap: null };
    const edited = plan ? editedNumbers(f, play) : new Map<string, Edited[]>();
    const planned = plan && (plannedSteps({ plan: planOf(dir) ?? "", sends: plan, functions: catalogNames(dir), twin: f.config.clay !== "live" })?.map((p) => (edited.has(p.key) ? { ...p, approved: edited.get(p.key)! } : p)) ?? null);
    const built = plan && opened?.draft !== false ? withFieldNames(f, play, builtSteps(f, play)) : null;
    const missing = [
      ...(builds && !signedSnapshot(f, play) ? [`snapshot.json ${existsSync(join(dir, "snapshot.json")) ? "can't be read, or isn't as Greenware signed it" : "is missing"}. Without it this can't show which version goes live, which steps it has, or what Build added and left out`] : []),
      ...(play.deliverable === "workflow" && snap && !snap.planGraph ? ["snapshot.json holds no comparison of the draft with the plan, so this can't show what Build added or left out"] : []),
      ...(play.deliverable === "workflow" && snap && !planned ? ["Greenware can't read the steps of the plan you approved (plan.md), so it can't say which of the draft's steps you approved, or what is missing. Compare the draft with the plan yourself"] : []),
      ...(play.deliverable === "workflow" && snap && planned && !built ? ["Greenware can't read which steps the draft has, so it can't compare them with the plan you approved"] : []),
      ...(all && play.deliverable === "workflow" && cuts.problem ? [cuts.problem] : []),
    ];
    return {
      gate, ref, where: whereOf(f, play), ledger: ledgerNotes(f, play), others, ...moved, held: all ? heldAudienceLines(f, play) : [], unaudited: unaudited ? `Can't be approved: ${auditProblemLine(unaudited)}` : null, replan: replan ? `Can't be published as planned: the plan compares with a list. To plan it again: ${replan.command}` : null, missing, idea: play.idea, reading: currentReading(f, play), people: all && play.deliverable === "workflow" ? peopleOf(dir, cuts.cuts) : [], sources: all && play.deliverable === "workflow" ? otherSources(dir, cuts.cuts) : [], starting: play.deliverable === "workflow" ? firstRuns(f, play) : null, isFunction: buildsFunction(play.deliverable), report: gateBReport(f, play, opened?.steps), opening: confirmedOpening(f, play), toCheck: stopTexts(f, play, opened?.planLines ?? MOST_PLAN_LINES), goLive: goLiveOf(f, play), measured: measuredCredits(f, play), ...(plan ? { planned, built, ...(snap ? { starts: startsFacts(f, play, planOf(dir) ?? "") } : {}) } : {}),
      cost: { measured: measuredLine(f, play), spent: spentLine(f, play), others: othersLine(f, play), signals: signalPrices(f, play, "B"), estimate: estimated && estimated.source === "draft" ? runCost(estimated) : null },
      siblings: play.deliverable === "workflow" ? recordedLiveSiblings(f, play) : [], itself: play.deliverable === "workflow" ? recordedLiveItself(f, play) : undefined,
      ...capsOf(f, play), untested: untestedSteps(f, play, opened?.draft),
      got: play.deliverable === "workflow" ? whoGotRows(f, play) : null, gets: sendLines(f, play, "B"), outs: optOutListLines(f, play, "B"), lists: savedListLines(f, play, "B"), undecided: undecidedAtB(f, play), records: optOutRecordLines(f, play, "B"), suppression: unusedSuppressionLines(f, play, "B"), keeps: play.deliverable === "workflow" ? namedLines(f, play, "B") : [],
      owed: owedLines(f, play), todos: play.deliverable === "workflow" ? ackableTodos(f, play).map(({ key }) => ({ key })) : [], refusal: gateBRefusal(f, play), ...(exportCommands(f, play).length ? { results: exportCommands(f, play) } : {}), later: laterLines(f, play), repsChanged: repsChangedLines(f, play), signals: engineSignalLines(f, play), trusts: trustsListLine(f, play),
      ownerMoved: ownerFieldMovedLine(f, play), leftOwner: leftOwnerLines(f, play), owners: ownersAtB(f, play),
    };
  }
  const cuts = all && play.deliverable === "workflow" ? readCutCounts(dir) : { cuts: [], problem: null };
  const countedAt = cuts.cuts.length ? loadCounts(dir)?.at : undefined;
  let list: GateAFacts["list"];
  let decisions: OpenDecision[] = [];
  try {
    list = opened?.list ?? gateAList(f, play);
    decisions = openDecisions(f, play);
  } catch (e) {
    list = { problem: cut((e as Error).message, 200) };
  }
  const pending = pendingRulings(f, play);
  const queries = queryLines(f, play);
  const noHoldouts = holdoutsCoveredByDecision(f, play);
  const requirements = loadRequirements(dir);
  const asked = new Set(decisions.flatMap((d) => [d.name, ...(d.keys ?? []), ...(d.alsoBy ? [d.alsoBy] : [])]));
  const estimate = planEstimate(f, play);
  const cap = pipelineFor(play.deliverable).some((s) => s.id === "verify") ? creditLimit(f, play) : null;
  const base = { volume: planVolume(f, play), cap, signals: signalPrices(f, play, "A") };
  let fields: string[] = [];
  const took = acceptedDefaults(f, play);
  let owed: GateAFacts["owed"] = [];
  try {
    fields = play.deliverable === "workflow" ? (loadPrereqs(dir)?.fields ?? []).map((x) => x.name) : [];
    const whole = todoText(f, play);
    const settings = new Map(personTodos(f, play).flatMap((x) => (x.setting ? [[x.key, `setting ${x.setting.name}${x.required ? "" : ", optional"}; find it in ${stop(x.setting.where)}`] as const] : [])));
    owed = play.deliverable === "workflow" ? owedTodos(f, play).map((x) => ({ ...x, what: whole(x.what), ...(settings.has(x.key) ? { find: settings.get(x.key)! } : {}) })) : [];
  } catch {
    // gateACreates says that prereqs.json can't be read
  }
  return {
    gate, ref, where: whereOf(f, play), ledger: ledgerNotes(f, play), others, ...moved, missing: cuts.problem ? [cuts.problem] : [], idea: play.idea, reading: currentReading(f, play), plan: play.deliverable === "workflow" ? planShape(dir) : null, workflow: play.deliverable === "workflow", runs: runsOf(play),
    sends: readPlanSends(f, play), outs: optOutListLines(f, play, "A"), lists: savedListLines(f, play, "A"), records: optOutRecordLines(f, play, "A"), ...(play.deliverable === "workflow" ? { gets: sendLines(f, play, "A"), keeps: namedLines(f, play, "A") } : {}), counts: cuts.cuts, ...(countedAt ? { countedAt: utc(countedAt) } : {}),
    cost: estimate ? { ...estimate, ...base } : { perRun: null, ...base },
    goLive: goLiveOf(f, play), words: [...partOf(dir, "spec.md", "Goal", "The goal, as spec.md writes it"), ...partOf(dir, "plan.md", "Cost estimate", "The planner's notes on cost (plan.md)")],
    privateFields: fields.filter((x) => PRIVATE.test(x)),
    guesses: takenAs(requirements, "guess", asked), inferred: takenAs(requirements, "inferred", asked),
    assumed: assumedAnswers(loadQuestions(f, play)).map((x) => ({ id: x.id, question: x.question, answer: x.answer ?? "none", by: { agent: "the agent's answer", default: "the default" }[assumedBy(x, took)] ?? assumedBy(x, took), ...(took.has(x.id) ? { accepted: true as const } : {}) })),
    standing: ((q) => standingAnswers(f, play.client).map((a) => ({ said: standingSaid(a), by: (q?.questions ?? []).filter((x) => standingFor([a], x).length).map((x) => ({ id: x.id, answer: x.answer ?? "not answered", by: x.answeredBy === "human" ? "your answer" : x.answeredBy === "agent" ? "the agent's answer" : "the default", ...(x.status === "assumed" ? { over: true as const } : {}) })) })))(loadQuestions(f, play)),
    changeAssumed: changeAssumed(f, play), list, decisions,
    rulings: decisions.some((d) => d.options?.length) ? null : pending.needsRuling, ownNumbers: ownNumbers(decisions)?.why ?? null, owed,
    workbook: conversionLines(dir),
    groups: {
      lead: nothingHandedOff(f, play).map(({ text }) => ({ text, tone: "bad" as const })), replanned: replannedLines(f, play), risks: play.deliverable === "workflow" || existsSync(join(dir, "plan.md")) ? planRisks(dir) : [], reps: repsGateLines(f, play, "problem" in list ? undefined : list.reps).map((text) => ({ text, tone: "warn" as const })), ownersFrom: ownersFromLine(f, play),
      queries: [...queries.answered, ...queries.rest], holdouts: noHoldouts ? holdoutsDecisionLine(noHoldouts) : null, meanings: fieldMeaningLines(f, play), profile: profileLine(f, play), answers: answerLines(f, play), creates: gateACreates(f, play),
      suppression: unusedSuppressionLines(f, play, "A"), signalEvents: signalEventLines(f, play), notOnboarded: readinessWarning(f, play.client) || null, unreadable: pending.unreadable ?? null,
    },
  };
}

/** `opened` is the review whose hash the same screen prints; without it a pane shows the last steps read. */
export const gateBlock = (f: Factory, play: PlayState, gate: "A" | "B", opened?: Opened | null): GateBlock => buildGateBlock(gateFacts(f, play, gate, opened));

// ---------------------------------------------------------------------------------------------------------------------
// The block as lines, for a view to lay out

const TONES: Record<Severity, ReviewLine["tone"]> = { bad: "bad", warn: "warn", good: "good", info: undefined, dim: "dim" };
const sectionLines = (s: GateSection): ReviewLine[] => [{ text: s.title, tone: "heading" }, ...s.lines.map((l) => { const deep = "  ".repeat(1 + (l.indent ?? 0)); return { text: `${deep}${l.text}`, tone: TONES[l.severity], ...(l.lead ? { lead: deep.length + l.lead } : {}) }; })];

/** `! ` before what a person must not miss, so it stands out where there is no colour too. */
export const marked = (l: ReviewLine): ReviewLine => ((l.tone === "warn" || l.tone === "bad") && !/^ *[✓✗?◇] /.test(l.text) ? { ...l, text: l.text.replace(/^( *)(?=[^ ])/, "$1! ") } : l);

export function blockLines(b: GateBlock, part: "decide" | "details" | "all" = "all"): ReviewLine[] {
  return [
    ...(part === "details" ? [] : [{ text: b.title, tone: "heading" as const }, ...(b.where.text ? [{ text: b.where.text, tone: TONES[b.where.severity] }] : []), ...b.sections.flatMap(sectionLines)]),
    ...(part === "decide" ? [] : b.details.flatMap(sectionLines)),
  ];
}

const isMarked = (l: BlockLine) => l.severity === "bad" || l.severity === "warn";

/**
 * What an agent has to say out loud before it asks for a yes, in the block's own order: every marked line, and the plain
 * ones that say what a yes covers unasked, what wasn't built and why. The same lines as on the screen, whole. One that
 * hangs under a line that isn't said carries that line first.
 */
export function gateWarnings(b: GateBlock): string[] {
  const says = (l: BlockLine) => isMarked(l) || !!l.say;
  return [...b.sections, ...b.details].flatMap((s) => s.lines.flatMap((l, i) => {
    if (!says(l)) return [];
    const over = s.lines.slice(0, i).reverse().find((x) => (x.indent ?? 0) < (l.indent ?? 0));
    return [`${over && !says(over) ? `${over.text.replace(/:$/, "")}: ` : ""}${l.text}`];
  }));
}

/** Beside a prompt, once the block has been read: what a yes does or rests on, then the first thing that is wrong and how many lines are marked. */
export function inShort(b: GateBlock): { says: string; costs: string[]; does: string | null; problem: { first: string; count: string } | null } {
  const heavy = b.sections.flatMap((s) => s.lines.filter(isMarked));
  const first = (b.sections.find((s) => s.id === "verdict") ?? b.sections.find((s) => s.id === "does" || s.id === "acts"))?.lines[0]?.text ?? b.where.text;
  const cost = b.sections.find((s) => s.id === "cost")?.lines ?? [];
  const costs = cost.filter((l) => /^(?:One scheduled pass|No scheduled pass|A run|A month|About|Over a cost limit|May go over a cost limit|Can't tell whether it keeps a cost limit)\b/.test(l.text)).map((l) => l.short ?? l.text);
  return { says: first, costs, does: b.yes ?? null, problem: heavy.length ? { first: heavy[0]!.text, count: `${plural(heavy.length, "line")} marked !` } : null };
}

/** Every line of a gate, details included, without marks: for a reader that looks for a fact. */
export const gateReviewLines = (f: Factory, play: PlayState, gate: "A" | "B", opened?: Opened | null, { others = true, planLines }: Pick<Opened, "others" | "planLines"> = {}): ReviewLine[] =>
  blockLines(gateBlock(f, play, gate, { ...opened, others, ...(planLines === undefined ? {} : { planLines }) }));

/** Gate B's lines from a report alone. */
export const gateBLines = (report: GateBReport): ReviewLine[] =>
  blockLines(buildGateBlock({ gate: "B", ref: "", where: null, report, goLive: { changes: [], problem: null }, measured: null, cost: null, got: null, owed: [], later: [], repsChanged: [], signals: [], trusts: null })).slice(1);
