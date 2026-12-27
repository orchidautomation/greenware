import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { confirmedInShort, confirmedOpening, NOTHING, otherwiseConfirmed, type Proof, WEAK } from "./confirmed.ts";
import { costCaps, costCapWarnings, creditEstimate, creditLines, draftEstimate, measuredCredits, measuredLine, othersLine, planEstimate, planVolume, spentLine } from "./credits.ts";
import { type CutCount, cutLine, loadCounts, readCutCounts, utc } from "./cuts.ts";
import { decidedSinceLines, decidedSincePlan, otherSinceLines, sincePlanLines } from "./decided.ts";
import { settledReuse } from "./declarations.ts";
import { holdoutsDecisionLine } from "./decisions.ts";
import { engineSignalLines } from "./engine-signals.ts";
import { type Factory, loadClient } from "./factory.ts";
import { type GateAList, gateAList } from "./gate-asks.ts";
import { optionLabel } from "./gate-decisions.ts";
import { builtSteps, type DraftSteps, draftStepLines, staysOffLines, stepLine } from "./gate-steps.ts";
import { acceptanceWhy, holdoutsCoveredByDecision, listedAfterGateA, openDecisions, ownNumbers, pendingRulings, type OpenDecision, notCheckedLine, wasReviewed } from "./gates.ts";
import { GOLIVE_FILE, goLiveEdits, type GoLiveView, goLiveLines, goLiveTriggers, loadGoLive, signedTriggerNames, triggerAudience } from "./golive.ts";
import { type GoLiveChange, goLiveChange } from "./golive-changes.ts";
import { rowAudienceIds } from "./audience-recipes.ts";
import { profileLine } from "./icp.ts";
import { compareNumbers, type Edited, type Numbers, readings, saidNumbers, settingOf, wordOf } from "./numbers.ts";
import { overlapLines } from "./overlap.ts";
import { type OwedTodo, owedLines, owedTodos } from "./owed.ts";
import { buildsFunction, pipelineFor } from "./pipeline.ts";
import { NAMES_NO_RISK, planRisks } from "./plan-risks.ts";
import { ledgerNotes } from "./ledger-notes.ts";
import { recordedAudiences } from "./live-audience.ts";
import { namedLines, recordedLiveSiblings } from "./live-workflows.ts";
import { nodeKind, parsePlanNodeTable, planRows, stepKey } from "./plan-graph.ts";
import { audienceText, heldAudienceLines, planAudiencesSinceGateA } from "./plan-audiences.ts";
import { type BuiltStep, type BuiltSteps, byDeclaration, matchSteps, type PlannedStep, plannedSteps, reasonsIn, type StepMatch, weightOf } from "./plan-match.ts";
import { planSends, type PlanSends, type PlanStep } from "./plan-sends.ts";
import { playDir, refString, type Reading } from "./play.ts";
import { nothingHandedOff, repsGateLines, trustsListLine, whoGotRows } from "./play-reps.ts";
import { assumedAnswers, changeAssumed, loadQuestions } from "./questions.ts";
import { readinessWarning } from "./readiness.ts";
import { currentReading } from "./reading.ts";
import { oneLine } from "./reasons.ts";
import { loadRequirements, type RequirementsFile } from "./requirements.ts";
import {
  answerLines, csvRowsLine, cut, fieldMeaningLines, type GateACreates, gateACreates, type GateBAssertion, type GateBReport, gateBReport, laterLines, ownRowsLine, plainLine, queryLines, replannedLines, repsChangedLines,
  type ReviewLine, runRowsLine, signalEventLines, todoText, unusedSuppressionLines,
  optOutListLines,
} from "./review.ts";
import type { PlayState } from "./schemas.ts";
import { declaredSends, sendLines } from "./send-to.ts";
import { loadPrereqs, loadSetup, personTodos } from "./setup.ts";
import { readSnapshot, shownSnapshot } from "./snapshot.ts";
import { catalogNames, declaredWriteSwitches, primitiveNodes } from "./standard-constraints.ts";
import { TRIGGER_TYPES } from "../clay/triggers.ts";
import { runCost } from "./run-cost.ts";
import { ADVISED } from "./advice.ts";
import { type FirstRun, firstRuns, publishStarts, runFor } from "./first-run.ts";
import { type BuiltStart, builtPace, HOURS, matchStarts, often, onSchedule, plannedPace, type PlannedStart, plannedStarts, type StartMatch, type StartPair } from "./trigger-match.ts";
import { audienceTable, section as planSection } from "./validate.ts";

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
  /** The same for one row beside a prompt, what counts first, because a narrow screen cuts its end. */
  short?: string;
}

export type SectionId =
  | "first" | "does" | "acts" | "who" | "cost" | "risks" | "answer" | "verdict" | "rest" | "more"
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
  /** What must still be on screen beside a prompt, each a few words: what is newer than the plan, then the test runs that failed. The sections have it whole. */
  beside?: string[];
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
  return { ...l, text: plainLine(l.text).trim(), ...(l.short ? { short: plainLine(l.short).trim() } : {}) };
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

const besides = (short: readonly string[] = []): { beside?: string[] } => (short.length ? { beside: short.map(plainLine) } : {});

/** Who gets what each step sends, as send-to.ts words it. Its heading goes when every step is one that nobody gets anything from. */
const whoGets = (lines: readonly ReviewLine[] = []): BlockLine[] => (lines.slice(1).every((l) => /→ nobody(?:: the plan says|, says the plan$)/.test(l.text)) ? taken(lines.slice(1), -1) : taken(lines));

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
  /** People who said no and whom the plan doesn't leave out, one line each with its own tone: among the first lines at both gates. */
  notLeftOut?: ReviewLine[];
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
  /** Published plays that the idea names, which keep running (live-workflows.ts). */
  keeps?: string[];
  counts: CutCount[];
  /** When Clay gave them: a play can wait at the gate for days. */
  countedAt?: string;
  cost: { perRun: number; perMonth: number; volume: number | null; cap: number | null; signals: string[] } | { perRun: null; volume: number | null; cap: number | null; signals: string[] };
  privateFields: string[];
  goLive: GoLiveChanges;
  /** Parts of the spec and the plan, as written. */
  words: { title: string; lines: string[] }[];
  guesses: Guess[];
  /** Inferred from what Research found, not confirmed. */
  inferred: Guess[];
  assumed: { id: string; question: string; answer: string; by: string }[];
  changeAssumed: string | null;
  list: GateAList | { problem: string };
  decisions: OpenDecision[];
  /** needs-ruling.md, when its options aren't the plan's data. */
  rulings: string | null;
  ownNumbers: string | null;
  /** `find`: which value of the workflow it is, and where a person finds it. */
  owed: (OwedTodo & { find?: string })[];
  groups: {
    lead: ReviewLine[]; replanned: ReviewLine[]; risks: string[]; reps: ReviewLine[]; queries: ReviewLine[]; holdouts: string | null; meanings: ReviewLine[];
    /** How the play stands to the client's approved profile, and what wasn't compared. */
    profile: { text: string; warn: boolean } | null;
    answers: ReturnType<typeof answerLines>; creates: GateACreates; suppression: ReviewLine[]; signalEvents: ReviewLine[]; notOnboarded: string | null; unreadable: string | null;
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
  const runs = [...new Set(TRIGGER_TYPES.filter((t) => workflow && starts.some((s) => new RegExp(`(?<![\\w-])${t}(?![\\w-])`).test(s))).flatMap((t) => runFor(t) ?? []))].join("; ");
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

/** Without the file nothing says what changes, and Publish applies nothing: that is not the same as a plan that says so. */
const noGoLive = (missing: "gone" | "none"): BlockLine => missing === "gone"
  ? line(`${GOLIVE_FILE} is gone: an earlier review of this play had it. Unless the plan was written again without it, this can't show what was to change at go-live, and Publish would change nothing`, "warn")
  : line(`There is no ${GOLIVE_FILE}, the file that says what changes at go-live, so Publish changes nothing. A plan that changes nothing may leave it out. If this plan had one, it is gone`);

/**
 * What Publish changes after Gate B, each by itself, what can't be taken back first. No draft exists yet, so it goes by
 * the plan: once live, whatever a changed setting lets out of Clay stays out.
 */
function changesAtA({ changes, problem, missing }: GoLiveChanges, sends: PlanSends | null): BlockLine[] {
  if (problem) return [line(`What changes at go-live can't be read: ${problem}`, "bad")];
  if (missing) return sends ? [noGoLive(missing)] : [];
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
/** The cost of a setting nobody tested: an estimate where one number says it, and that it isn't known everywhere else. Marked where the change stands; the cost section repeats it plainly. */
function costAtLive(changes: readonly GoLiveChange[], measured: { total: number; perMonth: number | null } | null | "not yet"): BlockLine[] {
  const moved = changes.filter((c) => c.volume);
  if (!moved.length) return [];
  const looser = moved.filter((c) => c.volume!.looser);
  const what = `Go-live changes how much it does: ${moves(moved)}${looser.length ? `. ${looser.length === moved.length ? "That" : `The ${looser.map((c) => /the (.*?) of /.exec(c.says)?.[1] ?? "bar").join(" and ")}`} may let more records through` : ""}`;
  if (measured === "not yet") return [line(`${what}. Tests run at the tested setting, so the cost they measure is for that one. What it costs at the live one isn't known`, "warn")];
  // How often it starts, and on how many, is counted in the runs already.
  const each = perRecord(moved);
  const ratio = each.length === 1 ? each[0]!.volume!.ratio : null;
  if (!measured || !ratio) return [line(`${what}. ${measured ? "The measured cost is for the tested setting. " : ""}What it costs at the live one isn't known`, "warn")];
  const of = (n: number) => number(Math.round(n * ratio));
  return [line(`${what}. The measured cost is for the tested setting. At the live one expect ${ratio > 1 ? "up to" : "no less than"} about ${of(measured.total)} credits a run${measured.perMonth === null ? "" : ` and ${of(measured.perMonth)} a month`}, if the cost follows ${moved.length === 1 ? "that number" : moves(each).replace(/ from [^"]*$/, "")}`, "warn")];
}
/** The changes at go-live that make one record cost more or less. A trigger's change how many records there are. */
const perRecord = (changes: readonly GoLiveChange[]) => changes.filter((c) => c.volume && !/^trigger /.test(c.raw));
const plainly = (lines: readonly BlockLine[]): BlockLine[] => lines.map((l) => ({ ...l, severity: "info" as const }));

const needsDone = (x: GateAFacts["owed"][number]): BlockLine[] => [
  line(`${x.afterGoLive ? "Only after go-live" : "Before go-live"}, you: ${x.key}: ${stop(x.what)}${x.find ? ` (${x.find})` : ""}. Until then: ${x.without}${x.check ? `. ${x.check}` : ""}`, x.afterGoLive ? "warn" : "info"),
];

function answersAtA(x: GateAFacts): BlockLine[] {
  const { list, groups: g } = x;
  if ("problem" in list) return [line(`What approving needs from you can't be listed: ${list.problem}`, "bad")];
  const { asks, accepts, settled, kept } = list;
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
    ...(accepts.length ? [line("Approving also accepts:"), ...accepts.map((a) => said(line(a.what, a.kind === "field_budget" ? "warn" : "info", 1)))] : []),
    ...(x.guesses.length ? [line(`Approving accepts ${x.guesses.length === 1 ? "this guess, which" : `these ${x.guesses.length} guesses, which`} nobody confirmed:`), ...[...x.guesses].sort((a, b) => weight(a) - weight(b)).map((y) => line(`${stop(y.need)}: ${stop(y.taken)}${y.decides.length ? ` (decides: ${y.decides.map(stop).join("; ")})` : ""}`, weight(y) === 0 ? "warn" : "info", 1))] : []),
    ...(x.assumed.length ? [line(`Approving keeps ${x.assumed.length === 1 ? "this answer" : `these ${x.assumed.length} answers`}, which you didn't type:`), ...x.assumed.map((y) => line(`${y.id} ${/[?.!:]$/.test(y.question) ? y.question : `${y.question}:`} ${y.answer} (${y.by})`, "info", 1)), ...(x.changeAssumed ? [line(`To change one: ${x.changeAssumed}`, "dim", 1)] : [])] : []),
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

function blockA(x: GateAFacts): GateBlock {
  const { groups: g } = x;
  const list = "problem" in x.list ? null : x.list;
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
        ...unreadLedger(x), ...unshown(x), ...taken(x.notLeftOut ?? []), ...taken(g.lead), ...taken(g.suppression), ...taken(g.replanned),
        ...(named ? g.risks.map((r) => line(`The plan itself says: ${r}`, "warn")) : []),
        ...(g.unreadable ? [line(`requirements.json can't be read (${g.unreadable}): blocked requirements may be hidden, so your ruling is needed before approving`, "bad")] : []),
        ...taken(g.creates.problem),
      ]),
      ...section("does", "DOES", doesAtA(x)),
      ...section("acts", acts?.title ?? "WHEN YOU APPROVE", [...(x.runs ? [line(x.runs)] : []), ...(x.keeps ?? []).map((l) => line(l, "warn")), ...(acts?.lines ?? []), ...changesAtA(x.goLive, x.sends), ...(acts?.open ?? [])]),
      ...section("who", "WHO", [
        ...(g.profile ? [line(g.profile.text, g.profile.warn ? "warn" : "info")] : []),
        ...whoGets(x.gets),
        ...taken(x.outs ?? []),
        ...x.counts.filter(inFront).map((c) => countLine(c, x.countedAt)),
        ...(x.privateFields.length ? [line(`Keeps private data about people in Clay: ${quoted(x.privateFields)}`, "warn")] : []),
        ...taken(g.creates.names, -2),
        ...taken(g.reps),
      ]),
      ...section("cost", "COST", costAtA(x.cost, plainly(costAtLive(x.goLive.changes, "not yet")), x.workflow ? x.plan?.starts ?? [] : null)),
      ...section("risks", "COULD GO WRONG", [...newer(x), ...loudFirst([
        ...clashes(x.decisions, steps),
        ...(list?.risksSaid === "none" ? [line(NAMES_NO_RISK)] : named ? [] : g.risks.map((r) => line(r, "warn"))),
        ...flagged.flatMap((a) => taken(a, -1)).map((l) => ({ ...l, text: l.text.trim().replace(/^(Q\d+) you: /, "Check what became of your answer to $1: ") })),
        ...taken(g.queries), ...taken(g.meanings),
        ...(g.holdouts ? [line(g.holdouts, "warn")] : []),
        ...taken(g.creates.ended, -1), ...taken(g.creates.leftover), ...taken(g.creates.reopened.filter((l) => l.tone !== "dim")),
        ...open.flatMap(needsDone),
        ...taken(g.creates.rows.filter((l) => l.tone === "warn")),
        ...(g.notOnboarded ? [line(g.notOnboarded, "warn")] : []),
      ]), ...otherPlays(x)]),
      ...section("answer", "YOUR ANSWER", answers),
      ...more(x.ref, details),
    ],
    details,
    ...(creates ? { yes: plainLine(creates) } : {}),
    ...besides(x.movedShort),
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
  /** People who said no and whom the plan doesn't leave out, one line each with its own tone: among the first lines at both gates. */
  notLeftOut?: ReviewLine[];
  missing?: string[];
  idea?: string;
  /** Decompose's first reading of the idea. */
  reading?: Reading | null;
  /** The records each source audience holds, and what the plan expected. `now`: read in Clay when the play got here; null when Clay gave no count. */
  people?: { name: string; kind?: string | null; now: number | null; expected: string; /** Counted before the play got here. */ last?: true }[];
  isFunction?: boolean;
  report: GateBReport;
  /** Gate B's first lines, from confirmed.ts: what was confirmed on real records, then the warning that test runs failed or can't be read. */
  opening?: string[];
  goLive: GoLiveChanges;
  /** What a run was measured to cost, for the cost at a setting nobody tested. */
  measured: { total: number; perMonth: number | null; volume?: number | null } | null;
  /** The steps of the plan Gate A approved. Without them nothing in the draft can be called planned. */
  planned?: PlannedStep[] | null;
  /** The draft's steps, as Clay last showed them. */
  built?: BuiltSteps | null;
  /** What starts the plan, and what starts the draft once golive.md is applied. Not there for a play without a plan of steps. */
  starts?: { planned: PlannedStart[]; built: BuiltStart[] };
  cost: { measured: string; spent: string; others: string | null; signals: string[]; /** Clay's own figure for the draft, when no run was measured. */ estimate?: string | null } | null;
  /** This client's other published workflows with the same name or trigger, as Clay listed them when the play got here. */
  siblings?: { id: string; name: string; reasons: string[] }[];
  /** What the measured cost is above, of the caps a person set. */
  overCap: string[];
  /** When its first run would be, by the settings of the triggers that go live. */
  starting?: FirstRun[] | null;
  /** The plan's other sources, as Clay last counted them, free of charge. */
  sources?: { name: string; kind: string | null; now: number | null; expected: string }[];
  /** The monthly limits a person set. */
  monthCaps?: { id: string; credits: number }[];
  /** The limits a person set on one run. */
  runCaps?: { id: string; credits: number }[];
  /** The steps that publishing turns on and no whole test ran, null when nobody can tell which, and Clay's estimate of the whole draft. */
  untested?: { skipped: string[] | null; estimate: { total: number | null; atLeast: boolean } | null };
  /** Who the tested rows go to, or that nobody gets them or that Greenware can't tell. */
  got: { text: string; short: string | null; tone?: "bad" | "warn" } | null;
  /** Who gets what each step sends or writes, as built. */
  gets?: ReviewLine[];
  /** Which saved opt-out lists it applies or only checks, and what the tests showed of them. */
  outs?: ReviewLine[];
  /** Published plays that the idea names, which keep running. */
  keeps?: string[];
  owed: ReviewLine[];
  later: ReviewLine[];
  repsChanged: ReviewLine[];
  /** The signals approved at Gate A, and where each stands. */
  signals: string[];
  trusts: string | null;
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
    const [first, warning] = x.opening ?? [];
    const sure = c.by.records.length && !c.by.unverified.length && !c.unchecked && !WEAK.some((k) => c.by[k].length) && !c.by.assumed.length;
    if (first) lines.push(line(first, c.by.failed.length ? "bad" : sure ? "good" : "warn"));
    if (warning) lines.push(line(warning, "warn"));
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

/** Saves to Clay's own Audiences that start nothing else and that nothing changed: what every play does. */
const ownSaves = (r: GateBReport) => (r.draftSteps?.steps ?? []).filter((s) => s.audiences && !s.starts && !s.moved && !s.changed && !s.began && !s.ran && !s.gone && s.live !== null);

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
    ...(x.siblings ?? []).map((s) => line(`${s.id} "${s.name}" is live already, with the same ${s.reasons.join(" and ")}. It stays published next to this one, and Greenware can't unpublish it: do that in Clay first to replace it`, "warn")),
    ...(x.keeps ?? []).map((l) => line(l, "warn")),
  ];
  const go: GoLiveView | undefined = r.goLive;
  if (go && !go.edits.length && !go.problem) lines.push(x.goLive.missing ? noGoLive(x.goLive.missing) : line("Nothing changes at go-live: the tested draft goes live as it is"));
  // What can't be taken back, then what makes a run do or cost more, then what can be set back.
  const edits = (go?.edits ?? []).map((e, i): [number, BlockLine] => {
    const door = go!.doors[i];
    const c = x.goLive.changes.find((y) => y.raw === e);
    const opens = c?.runMode && outside.length;
    const why = opens ? `, which turns on ${quotedOnce(outside.map((s) => s.name))}. What ${outside.length === 1 ? "it sends or writes" : "they send or write"} can't be taken back` : door ? `. ${door.why.replace(/^./, (l) => l.toUpperCase())}` : "";
    const can = opens || door?.door === "one-way" ? "Can't be undone" : door ? "Can be set back" : "Greenware can't tell whether this can be undone";
    return [can === "Can't be undone" ? 0 : can === "Can be set back" ? 3 : 1, line(`${can}: ${c?.says ?? e}${why}`, can === "Can be set back" ? "info" : "warn")];
  });
  edits.push(...costAtLive(x.goLive.changes, atTheTestedLimit(x)).map((l): [number, BlockLine] => [2, l]));
  lines.push(...edits.sort((a, b) => a[0] - b[0]).map((e) => e[1]));
  for (const l of d ? draftStepLines({ ...d, steps: loud }) : []) {
    const again = l.step && above.has(l.step.id) && !l.step.moved && !l.step.changed && !l.step.began;
    const pair = l.step?.why ? match?.pairs.find((p) => p.step.id === l.step!.id) : undefined;
    const aside = [
      ...(pair?.places ?? []).filter((p) => p.is === "unsaid").map((p) => `Its ${p.key} is ${p.value}, which the plan doesn't name`),
      ...(match?.moved?.find((m) => m.step.id === l.step?.id)?.unsaid ?? []).map((p) => `It runs on the default route of "${plainLine(p.name)}", and the plan doesn't say which route it is on`),
      ...(pair?.plan.says ? [`The plan's words: ${pair.plan.says}`] : []),
    ];
    lines.push(line(`${l.text.trim()}${aside.length ? `${/[.!?]$/.test(l.text.trim()) ? "" : "."} ${aside.map(stop).join(". ")}` : ""}`, l.heading || again ? "info" : "warn", l.heading || !l.step ? 0 : 1));
  }
  if (outside.some((s) => /campaign|sequence|enrol/i.test(`${s.name} ${s.why}`))) lines.push(line("Greenware doesn't start email sequences that are still drafts. A step that adds people to a running campaign does act"));
  return lines;
}

/** What starts the draft against what starts the plan. Null when there is nothing to compare with. */
const startsOf = (x: GateBFacts): StartMatch | null => (x.starts?.planned.length ? matchStarts(x.starts.planned, x.starts.built) : null);
/** Whether the draft is known to start as the plan does: the plan's runs a month are its own only then. */
const startsAsPlanned = (x: GateBFacts, m = startsOf(x)): boolean => !x.starts || (!!m && !m.added.length && !m.dropped.length && m.pairs.every((p) => !p.unlike.length));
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
    ...taken(x.held ?? []),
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

/** What one record through the workflow costs once live, from the least to the most. `high`: null when nobody can say how much it can be. */
interface Each {
  low: number;
  high: number | null;
  /** What the tests measured, which is `low` unless golive.md lowers a limit. */
  tested: number;
  /** Why the two aren't the same, or why the most isn't known: a sentence each, the skipped steps first. */
  why: string[];
  /** The most isn't known because steps ran in no test. Without it, because of a setting that golive.md changes. */
  more?: true;
}
/**
 * The tests' own figure, and what publishing adds to it: the steps it turns on, which no test paid for, by Clay's estimate
 * of the whole draft; and a limit that golive.md changes, if the cost follows that number. Null without a finished test run.
 */
function eachRecord(x: GateBFacts): Each | null {
  const tested = x.measured?.total ?? null;
  if (tested === null) return null;
  const moved = perRecord(x.goLive.changes);
  const ratio = !moved.length ? 1 : moved.length === 1 ? moved[0]!.volume!.ratio : null;
  const { skipped = [], estimate = null } = x.untested ?? {};
  const why: string[] = [];
  let top: number | null = tested;
  if (!skipped || skipped.length) {
    top = estimate && estimate.total !== null && !estimate.atLeast && estimate.total >= tested ? estimate.total : null;
    why.push(skipped ? `The tests skipped ${listed(skipped.map((name) => ({ name })))}, which publishing turns on` : "Publishing may turn on steps that the tests skipped, and Greenware can't tell which");
    why.push(top !== null ? (top > tested ? `The upper figure is Clay's estimate of the whole draft, ${number(top)} a record` : `Clay's estimate of the whole draft is no higher, ${number(top)} a record`)
      : estimate?.total == null ? "Clay gave no estimate of the whole draft, so the real cost is higher and nobody knows by how much"
      : estimate.atLeast ? `Clay's estimate of the whole draft, ${number(estimate.total)} a record, is only the least it can cost, so the real cost can be higher and nobody knows by how much`
      : `Clay's estimate of the whole draft, ${number(estimate.total)} a record, is lower than what the tests measured, so nobody knows what those steps add`);
  }
  const more = top === null;
  if (ratio === null) why.push("What it costs depends on a setting that go-live changes, so nobody can tell");
  else if (ratio !== 1) why.push(`Go-live ${moved[0]!.says}. The ${ratio > 1 ? "upper" : "lower"} figure has that in it, if the cost follows that number`);
  const tenth = (n: number) => Math.round(n * 10) / 10;
  return { tested, low: tenth(tested * Math.min(1, ratio ?? 1)), high: top === null || ratio === null ? null : tenth(top * Math.max(1, ratio)), why, ...(more ? { more: true as const } : {}) };
}

/** So many runs of it, in credits. */
interface Cost { low: number; high: number | null; more?: true }
const costOfRuns = (runs: number, each: Each): Cost => ({ low: Math.round(runs * each.low), high: each.high === null ? null : Math.round(runs * each.high), ...(each.more ? { more: true as const } : {}) });
/** Never only the lower figure: `about 42 to 87 credits`. */
const credits = ({ low, high, more }: Cost, per = ""): string =>
  high === null ? (more ? `more than ${number(low)} credits${per}, and nobody knows how much more` : `about ${number(low)} credits as tested${per}, and not known once live`)
  : `about ${high > low ? `${number(low)} to ` : ""}${number(high)} credits${per}`;

/** The plan's runs a month, by which `perMonth` was reckoned. */
const plannedRuns = (x: GateBFacts): number | null => {
  const m = x.measured;
  return !m || m.perMonth === null ? null : m.total > 0 ? m.perMonth / m.total : m.volume ?? null;
};
/** The plan's runs a month, for the records there are now where the plan says how many it counted on. */
function runsAtThePlansPace(x: GateBFacts): number | null {
  const runs = plannedRuns(x);
  const g = runs !== null ? growth(x.people) : null;
  return runs !== null && g ? runs * (g.now / g.planned) : runs;
}
/** Runs a month, where the draft starts as the plan does. Null when it doesn't, because its runs a month are then not the plan's. */
const monthlyRuns = (x: GateBFacts): number | null => (startsAsPlanned(x) ? monthNow(x)?.runs ?? runsAtThePlansPace(x) : null);

/** One pass of the draft's schedule: the records its audience holds now, one run each, or as many of them as its batch size lets one pass take. `why`: what isn't known of it. */
function onePass(x: GateBFacts): { runs: number; takes: string; reaches: string; hours: number | null } | { why: string } | null {
  const timed = (x.starts?.built ?? []).filter((b) => onSchedule(b.type));
  if (!x.starts) return { why: "Greenware can't read what starts the draft" };
  if (!timed.length) return null;
  if (timed.length > 1) return { why: `the draft has ${timed.length} schedules` };
  const [t] = timed as [BuiltStart];
  const hours = builtPace(t.schedule);
  // A plain timer starts one run each time, with no record behind it.
  if (t.type === "scheduled") return { runs: 1, takes: `the ${counted(1)} it takes now`, reaches: `the ${counted(1)} it reaches now`, hours };
  const [p, ...more] = x.people ?? [];
  const other = startsOf(x)?.pairs.some((y) => y.unlike.some((u) => u.what === "source" && u.is === "other"));
  if (t.type !== "audience_scheduled" || !p || more.length || p.now === null || (p.last && other)) return { why: "Greenware can't tell how many records one pass takes" };
  const all = counted(p.now, p.kind);
  if (t.batch && t.batch < p.now) {
    const some = `${number(t.batch)} of the ${all} it reaches now, by its batch size`;
    return { runs: t.batch, takes: some, reaches: some, hours };
  }
  return { runs: p.now, takes: `the ${all} it takes now`, reaches: `the ${all} it reaches now`, hours };
}
/** A month of such passes, for the records there are now. Null when a pass, or how often it comes, isn't known. */
function monthNow(x: GateBFacts): { runs: number; hours: number; reaches: string } | null {
  const pass = onePass(x);
  return pass && "runs" in pass && pass.hours ? { runs: pass.runs * (HOURS.month / pass.hours), hours: pass.hours, reaches: pass.reaches } : null;
}

/** A month by the draft's own schedule. Null when that schedule, or the plan's, isn't known. */
function atOwnPace(x: GateBFacts): { pace: { planned: number; built: number }; ratio: number; runs: number } | null {
  const m = startsOf(x);
  const pace = m?.pairs.length === 1 && !m.added.length && !m.dropped.length ? m.pairs[0]!.pace : undefined;
  // The plan's runs a month: the records the plan counted on, not the ones there are now.
  const base = plannedRuns(x);
  return pace && base !== null ? { pace, ratio: pace.planned / pace.built, runs: base * (pace.planned / pace.built) } : null;
}

/** What a cost says of a limit a person set. The most it can be is what counts, and only when the least is over too is it called over. */
function limitLine(id: string, cost: Cost, limit: number, how: string, per: "run" | "month"): BlockLine | null {
  const [is, set] = [credits(cost, ` a ${per}${how}`), number(limit)];
  if (cost.low > limit) return line(`Over a cost limit a person set: ${id}: ${is}, above the ${set} a person set`, "warn");
  if (cost.high === null) return line(`Can't tell whether it keeps a cost limit a person set: ${id}: ${is}. The limit is ${set}`, "warn");
  return cost.high > limit ? line(`May go over a cost limit a person set: ${id}: ${is}. Only the lower figure is within the ${set} a person set`, "warn") : null;
}
/** The limits a person set, against what a run and a month can cost once live. What was measured above one already has its own line (`overCap`). */
function limitLines(x: GateBFacts, each: Each): BlockLine[] {
  const planned = startsAsPlanned(x);
  const said = (id: string) => x.overCap.some((s) => s.startsWith(`${id}: `));
  const at = planned ? null : atOwnPace(x);
  const now = monthNow(x);
  const base = planned ? plannedRuns(x) : null;
  const ways = [
    ...(at ? [{ runs: at.runs, how: " as often as the draft starts" }] : []),
    ...(now ? [{ runs: now.runs, how: ` for ${now.reaches}` }] : []),
    ...(base !== null ? [{ runs: base, how: " at the plan's runs a month" }] : []),
  ].map((w) => ({ cost: costOfRuns(w.runs, each), how: w.how }));
  return [
    ...(x.runCaps ?? []).flatMap((c) => (said(c.id) ? [] : limitLine(c.id, { low: each.low, high: each.high, ...(each.more ? { more: true as const } : {}) }, c.credits, "", "run") ?? [])),
    ...(x.monthCaps ?? []).flatMap((c) => {
      if (planned && said(c.id)) return [];
      // One line for each limit, the worst news of it.
      const news = [(w: (typeof ways)[number]) => w.cost.low > c.credits, (w: (typeof ways)[number]) => w.cost.high === null, (w: (typeof ways)[number]) => (w.cost.high ?? 0) > c.credits].flatMap((is) => ways.find(is) ?? [])[0];
      if (news) return limitLine(c.id, news.cost, c.credits, news.how, "month") ?? [];
      return ways.length || planned ? [] : [line(`${c.id}: Greenware can't check the limit of ${number(c.credits)} credits a month that a person set, because what a month costs can't be told`, "warn")];
    }),
  ];
}
const MONTH = "A month, once it is on: ";
/** `short`: the same for the one row beside a prompt, the figure first, so that a narrow screen never cuts it. */
const costLine = (text: string, short: string, severity: Severity = "info"): BlockLine => ({ ...line(text, severity), short: short.replace(/^./, (c) => c.toUpperCase()) });
/** The month's cost of a draft that doesn't start as the plan does: by its own schedule, or that it can't be told. */
function otherPace(x: GateBFacts, each: Each | null): BlockLine {
  const m = startsOf(x);
  const at = each && atOwnPace(x);
  const now = each && monthNow(x);
  if (at) {
    const { pace, ratio, runs } = at;
    const month = costOfRuns(runs, each);
    const today = now ? `. For ${now.reaches}: ${credits(costOfRuns(now.runs, each))}` : "";
    return costLine(`${MONTH}${credits(month)}, if every start takes as many records as the plan counted on. The draft starts ${often(pace.built)} and the plan counted on ${often(pace.planned)}, so that is ${ratio >= 1 ? `${number(Math.round(ratio * 10) / 10)} times` : `${Math.round(ratio * 100)}% of`} what you approved${today}`,
      `${credits(month, " a month once on")}. It starts ${often(pace.built)}, not ${often(pace.planned)} as planned`, ratio > 1 || month.high === null ? "warn" : "info");
  }
  const because = m?.added.length || m?.dropped.length || m?.pairs.some((p) => p.unlike.some((u) => u.is === "other"))
    ? "because the draft doesn't start the way the plan counted on"
    : "because Greenware can't tell whether the draft starts as often, and for the same records, as the plan counted on";
  if (!now) return line(`${MONTH}can't be told, ${because}`);
  const month = costOfRuns(now.runs, each);
  return costLine(`${MONTH}${credits(month, `, for ${now.reaches}`)}. The plan's own number says nothing here, ${because}`, credits(month, ` a month once on, for ${now.reaches}`), month.high === null ? "warn" : "info");
}

/** Three costs, each by its name: testing, which is over; one pass of the schedule; and a month of them. */
function costAtB(x: GateBFacts): BlockLine[] {
  if (!x.cost) return [];
  const at = x.goLive.changes.some((c) => c.volume) ? "costs, at the tested setting," : "costs";
  const g = x.measured?.perMonth ? growth(x.people) : null;
  const [, run, month] = /^(.*); (about .*? a month at the plan's .*)$/s.exec(x.cost.measured) ?? [null, x.cost.measured, null];
  const [pass, each, now] = [onePass(x), eachRecord(x), monthNow(x)];
  const known = (x.people ?? []).filter((p) => p.now !== null).reduce((n, p) => n + p.now!, 0);
  /** Whether what a live run costs is what the tests measured, as far as anybody knows. */
  const same = !each || (each.high === each.low && each.low === each.tested);
  const [why, skipped] = [each?.why.map((w) => `. ${w}`).join("") ?? "", each?.why[0] ? `. ${each.why[0]}` : ""];
  const aRun = each && credits({ low: each.low, high: each.high, ...(each.more ? { more: true as const } : {}) }, " a run");
  const live = same ? "" : each!.high !== null ? `, and once live ${aRun!.replace(" credits a run", "")}` : each!.more ? ", and once live more than that, nobody knows how much" : ", and what it costs once live isn't known";
  const one = `One record through the workflow, a run, ${at} ${run}${live}${why}`;
  const events = [...new Set((x.report.goLive?.triggers ?? []).flatMap((t) => runFor(t.type) ?? []))].join("; ");
  const base = plannedRuns(x);
  const theirs = month && x.measured?.perMonth ? `The plan's own number${g ? `, for about ${number(Math.round(g.planned))}` : ""}: ${same ? month.replace(/^about /, "") : `${credits(costOfRuns(base!, each!))} at the plan's ${plural(Math.round(base!), "run")} a month`}` : "";
  const more = !!g && far(g.now, String(g.planned)) && g.now > g.planned;
  const loud = (c: Cost): Severity => (c.high === null ? "warn" : "info");
  const once = pass && "runs" in pass && each ? costOfRuns(pass.runs, each) : null;
  const passes = !each ? line(`One scheduled pass: not known, because no whole test run of this draft has completed`)
    : pass && "runs" in pass ? costLine(`One scheduled pass: ${credits(once!, `, for ${pass.takes}`)}. ${one}`, credits(once!, ` a scheduled pass, for ${pass.takes}`), loud(once!))
    : costLine(pass ? `One scheduled pass: not known, because ${pass.why}. ${one}` : `No scheduled pass${events ? `: it is ${events}` : ""}. ${one}`, `${aRun!}${pass ? ", and what one scheduled pass costs isn't known" : `. No scheduled pass${events ? `: it is ${events}` : ""}`}`, each.high === null ? "warn" : "info");
  const monthly = (runs: number, on: string, says: string, severity: Severity = "info"): BlockLine => {
    const c = costOfRuns(runs, each!);
    return costLine(`${MONTH}${credits(c, on)}${says}${skipped}`, credits(c, ` a month once on${on}`), c.high === null ? "warn" : severity);
  };
  const own = theirs ? `. ${theirs}` : "";
  const high = now && each ? costOfRuns(now.runs, each).high : null;
  return [
    line(`Testing, once: used ${x.cost.spent}. The limit covers all of this play's tests`), ...(x.cost.others ? [line(`Not counted: ${x.cost.others}`)] : []),
    ...(x.isFunction ? [each ? costLine(`A run ${at} ${run}${live}${why}`, aRun!, each.high === null ? "warn" : "info") : line(`A run: ${run}`)] : [passes]),
    ...(!month && !(now && each) ? (x.isFunction ? [] : [line(`${MONTH}not known${!each ? "" : ", because the plan gives no volume"}`)])
      : !startsAsPlanned(x) ? [otherPace(x, each)]
      : now && each ? [monthly(now.runs, `, ${often(now.hours)} for ${now.reaches}`, own, more || (!!x.measured?.perMonth && high !== null && high >= 2 * x.measured.perMonth) ? "warn" : "info")]
      : g ? [monthly(runsAtThePlansPace(x)!, ` for the ${records(g.now)} ${x.people!.some((p) => p.last) ? "last counted" : "it reaches now"}`, own, more ? "warn" : "info")]
      : [((says) => (same ? costLine(`${MONTH}${month}${says}`, month!) : monthly(base!, ` at the plan's ${plural(Math.round(base!), "run")} a month`, says)))(known ? `. Its audience holds ${records(known)}, and the plan gives no number to compare that with, so what a month costs at that size isn't known` : "")]),
    ...(x.cost.estimate ? [line(`Clay's estimate, which no test checked: ${x.cost.estimate}`)] : []),
    ...plainly(costAtLive(x.goLive.changes, atTheTestedLimit(x))),
    // A monthly limit was checked at the plan's runs a month, which mean nothing for a draft that starts another way.
    ...x.overCap.filter((s) => startsAsPlanned(x) || !(x.monthCaps ?? []).some((c) => s.startsWith(`${c.id}: `))).map((s) => line(`Over a cost limit a person set: ${s}`, "warn")),
    ...(each ? limitLines(x, each) : []), ...x.cost.signals.map((s) => line(s, "warn")),
  ];
}
/** What a run and a month cost before a changed limit is reckoned in: with the steps no test ran, where the most they cost is known. */
function atTheTestedLimit(x: GateBFacts): { total: number; perMonth: number | null } | null {
  const each = eachRecord({ ...x, goLive: { ...x.goLive, changes: [] } });
  if (!each || each.high === null) return null;
  const runs = monthlyRuns(x);
  const up = perRecord(x.goLive.changes).some((c) => (c.volume!.ratio ?? 0) > 1);
  const total = up ? each.high : each.low;
  return { total, perMonth: runs === null ? null : runs * total }; // rounded once, as the month above it is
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
    ...taken(x.notLeftOut ?? []),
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
    ...r.sentToBuild.map((a) => line(`sent to Build on a person's ruling, not confirmed fixed by a later passing run: ${a.text}`, "warn")),
    ...taken(x.owed), ...taken(x.repsChanged), ...(x.trusts ? [line(x.trusts, "warn")] : []), ...taken(x.later),
  ];
}

/** What approving takes. What makes each needed is marked where it stands above, so here it has no mark of its own. */
function answersAtB(r: GateBReport, holds: boolean, siblings: { id: string }[]): BlockLine[] {
  const c = r.coverage;
  const lines: BlockLine[] = [];
  if (c?.requiresFailedAcceptance) lines.push(line(`Your reason to publish with ${c.failedIds.join(", ")} failed (${c.failedIds.length} of ${c.total}): --accept-failed "<reason>"`));
  if (c?.requiresAcceptance) {
    lines.push(line(`Your reason to publish anyway, because ${acceptanceWhy(c).join("; ")}: --accept-unverified "<reason>"`));
  }
  if (siblings.length) lines.push(line(`Your yes to keeping ${siblings.length === 1 ? "the other workflow" : "the other workflows"} live too: ${siblings.map((s) => `--ack-live ${/^[\w-]+$/.test(s.id) ? s.id : "<its id in Clay>"}`).join(" ")}`));
  if (r.standards && !r.standards.applied.length) lines.push(line(`Your yes to publishing with no client rules checked: ${r.standards.total ? `none of the client's ${r.standards.total} applies` : "none are written down"} (--ack-no-standards)`));
  if (holds) lines.push(line("The to-dos above that hold the publish: do them, or name each with --ack-todo"));
  return lines.length ? [line(`Gate B needs ${lines.length === 1 ? "this" : `these ${lines.length}`} from you:`), ...lines.map((l) => said({ ...l, indent: 1 }))] : [line("Gate B needs nothing from you but your approval.")];
}

function blockB(x: GateBFacts): GateBlock {
  const { report: r } = x;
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
      ...section("first", "READ THIS FIRST", [...unreadLedger(x), ...(x.replan ? [line(x.replan, "bad")] : []), ...newer({ moved: x.decided }), ...unshown(x), ...against.first]),
      ...section("verdict", "VERDICT", verdict(x)),
      ...section("does", "DOES", doesAtB(x)),
      ...section("acts", "WHEN YOU APPROVE, THIS GOES LIVE", live ? actsAtB(x, against.above, against.match) : []),
      ...section("rest", "THE REST OF THE DRAFT, AGAINST THE PLAN", against.rest),
      ...section("who", "WHO", whoAtB(x)),
      ...section("risks", "COULD GO WRONG", [...newer(x), ...risksAtB(x, questioned), ...otherPlays(x)]),
      ...section("cost", "COST", costAtB(x)),
      ...section("answer", "YOUR ANSWER", answersAtB(r, x.owed.some((l) => /approve with --ack-todo/.test(l.text)), x.siblings ?? [])),
      ...more(x.ref, details),
    ],
    details,
    ...(yes ? { yes: plainLine(yes) } : {}),
    // The first line of the verdict stands beside the prompt already, and says when nothing was confirmed.
    ...besides([...(x.movedShort ?? []), ...(x.got?.short ? [x.got.short] : []), ...(r.confirmed ? confirmedInShort(r.confirmed).filter((l) => l !== NOTHING) : [])]),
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

/** What the plan's source audiences hold now, by Gate B's count of them, else as read for the trigger that runs on them, else as last counted. */
function peopleOf(dir: string, counts: readonly CutCount[]): NonNullable<GateBFacts["people"]> {
  const sources = counts.filter((c) => c.role === "source");
  const again = loadCounts(dir)?.again;
  /** Gate B's own count of the plan's audience, the one its approval keeps. */
  const counted = (c: CutCount | undefined) => (c && again && !again.failed && !c.error ? c.dsl : null);
  const live = recordedAudiences(dir);
  const run = live?.at === "gate_b" ? live.audiences : [];
  if (!run.length) return sources.map((c) => ({ name: c.name, kind: c.entityType, now: c.error ? null : c.dsl, expected: c.expected, ...(counted(c) === null ? { last: true as const } : {}) }));
  return [...new Map(run.map((a) => [a.audienceId, a])).values()].map((a) => {
    const cut = sources.find((c) => c.name === a.audienceId || c.name === a.plan?.name || c.name === a.name) ?? (run.length === 1 && sources.length === 1 ? sources[0] : undefined);
    return { name: a.name === null ? a.audienceId : `"${a.name}"`, kind: a.entityType, now: counted(cut) ?? a.count, expected: cut?.expected ?? "" };
  });
}

/** The plan's sources that no trigger runs on, where one does: who qualifies there is counted, and it isn't who enters. */
function otherSources(dir: string, counts: readonly CutCount[]): NonNullable<GateBFacts["sources"]> {
  const live = recordedAudiences(dir);
  const run = live?.at === "gate_b" ? live.audiences : [];
  const sources = counts.filter((c) => c.role === "source");
  if (!run.length || (run.length === 1 && sources.length === 1)) return [];
  return sources.filter((c) => !run.some((a) => c.name === a.audienceId || c.name === a.plan?.name || c.name === a.name)).map((c) => ({ name: c.name, kind: c.entityType, now: c.error ? null : c.dsl, expected: c.expected }));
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
function untestedSteps(f: Factory, play: PlayState): GateBFacts["untested"] {
  const edits = goLiveEdits(f, play);
  const turnsOn = typeof edits === "string" || edits.some((e) => e.target.kind === "node" && !goLiveChange(e).volume);
  const estimate = draftEstimate(f, play);
  return { skipped: (typeof edits === "string" ? null : builtSteps(f, play)?.onlyLive) ?? (turnsOn ? null : []), estimate: estimate && { total: estimate.total, atLeast: estimate.atLeast } };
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
/** `others`: false leaves out what changes without this play: the client's other plays, its decisions, and the records its audiences hold (shown.ts keeps those by name). */
export interface Opened { list?: GateAList | null; steps?: DraftSteps; others?: boolean }

export function gateFacts(f: Factory, play: PlayState, gate: "A" | "B", opened?: Opened | null): GateFacts {
  const dir = playDir(f, play);
  const ref = refString(play);
  const all = opened?.others !== false;
  const others = all ? overlapLines(f, play) : [];
  // At Gate B the draft exists already without a decision made since: that is the first thing to read there.
  const moved = !all ? {} : { movedShort: movedShort(f, play, gate), ...(gate === "B" ? { decided: decidedSinceLines(f, play, gate), moved: otherSinceLines(f, play, gate) } : { moved: sincePlanLines(f, play, gate) }) };
  if (gate === "B") {
    // Approved at Gate A by an older gw, and refused at Gate B: said before what was built.
    const replan = listedAfterGateA(f, play);
    const plan = readPlanSends(f, play);
    const estimated = creditEstimate(f, play);
    const cuts = readCutCounts(dir);
    const builds = play.deliverable === "workflow" || buildsFunction(play.deliverable);
    // One that isn't this play's own is named among the report's problems, and nothing is shown from it.
    const { snap, problem: notOwn } = builds ? readSnapshot(f, play) : { snap: null };
    const edited = plan ? editedNumbers(f, play) : new Map<string, Edited[]>();
    const planned = plan && (plannedSteps({ plan: planOf(dir) ?? "", sends: plan, functions: catalogNames(dir), twin: f.config.clay !== "live" })?.map((p) => (edited.has(p.key) ? { ...p, approved: edited.get(p.key)! } : p)) ?? null);
    const built = plan ? withFieldNames(f, play, builtSteps(f, play)) : null;
    const missing = [
      ...(builds && !snap && !notOwn ? [`snapshot.json ${existsSync(join(dir, "snapshot.json")) ? "can't be read, or isn't as Greenware signed it" : "is missing"}. Without it this can't show which version goes live, which steps it has, or what Build added and left out`] : []),
      ...(play.deliverable === "workflow" && snap && !snap.planGraph ? ["snapshot.json holds no comparison of the draft with the plan, so this can't show what Build added or left out"] : []),
      ...(play.deliverable === "workflow" && snap && !planned ? ["Greenware can't read the steps of the plan you approved (plan.md), so it can't say which of the draft's steps you approved, or what is missing. Compare the draft with the plan yourself"] : []),
      ...(play.deliverable === "workflow" && snap && planned && !built ? ["Greenware can't read which steps the draft has, so it can't compare them with the plan you approved"] : []),
      ...(all && play.deliverable === "workflow" && cuts.problem ? [cuts.problem] : []),
    ];
    return {
      gate, ref, where: whereOf(f, play), ledger: ledgerNotes(f, play), others, ...moved, held: all ? heldAudienceLines(f, play) : [], replan: replan ? `Can't be published as planned: the plan compares with a list. To plan it again: ${replan.command}` : null, missing, idea: play.idea, reading: currentReading(f, play), people: all && play.deliverable === "workflow" ? peopleOf(dir, cuts.cuts) : [], sources: all && play.deliverable === "workflow" ? otherSources(dir, cuts.cuts) : [], starting: play.deliverable === "workflow" ? firstRuns(f, play) : null, isFunction: buildsFunction(play.deliverable), report: gateBReport(f, play, opened?.steps), opening: confirmedOpening(f, play), goLive: goLiveOf(f, play), measured: measuredCredits(f, play), ...(plan ? { planned, built, ...(snap ? { starts: startsFacts(f, play, planOf(dir) ?? "") } : {}) } : {}),
      cost: { measured: measuredLine(f, play), spent: spentLine(f, play), others: othersLine(f, play), signals: signalPrices(f, play, "B"), estimate: estimated && estimated.source === "draft" ? runCost(estimated) : null },
      siblings: play.deliverable === "workflow" ? recordedLiveSiblings(f, play) : [],
      overCap: costCapWarnings(f, play), ...capsOf(f, play), untested: untestedSteps(f, play),
      got: play.deliverable === "workflow" ? whoGotRows(f, play) : null, gets: sendLines(f, play, "B"), outs: optOutListLines(f, play, "B"), keeps: play.deliverable === "workflow" ? namedLines(f, play, "B") : [],
      owed: owedLines(f, play), later: laterLines(f, play), repsChanged: repsChangedLines(f, play), signals: engineSignalLines(f, play), trusts: trustsListLine(f, play),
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
  const cap = pipelineFor(play.deliverable).some((s) => s.id === "verify") ? f.config.maxCreditsPerPlay : null;
  const base = { volume: planVolume(f, play), cap, signals: signalPrices(f, play, "A") };
  let fields: string[] = [];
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
    sends: readPlanSends(f, play), outs: optOutListLines(f, play, "A"), ...(play.deliverable === "workflow" ? { gets: sendLines(f, play, "A"), keeps: namedLines(f, play, "A") } : {}), counts: cuts.cuts, ...(countedAt ? { countedAt: utc(countedAt) } : {}),
    cost: estimate ? { ...estimate, ...base } : { perRun: null, ...base },
    goLive: goLiveOf(f, play), words: [...partOf(dir, "spec.md", "Goal", "The goal, as spec.md writes it"), ...partOf(dir, "plan.md", "Cost estimate", "The planner's notes on cost (plan.md)")],
    privateFields: fields.filter((x) => PRIVATE.test(x)),
    guesses: takenAs(requirements, "guess", asked), inferred: takenAs(requirements, "inferred", asked),
    assumed: assumedAnswers(loadQuestions(f, play)).map((x) => ({ id: x.id, question: x.question, answer: x.answer ?? "none", by: x.answeredBy === "agent" ? "the agent's answer" : "the default" })),
    changeAssumed: changeAssumed(f, play), list, decisions,
    rulings: decisions.some((d) => d.options?.length) ? null : pending.needsRuling, ownNumbers: ownNumbers(decisions)?.why ?? null, owed,
    groups: {
      lead: nothingHandedOff(f, play).map(({ text }) => ({ text, tone: "bad" as const })), replanned: replannedLines(play), risks: play.deliverable === "workflow" || existsSync(join(dir, "plan.md")) ? planRisks(dir) : [], reps: repsGateLines(f, play).map((text) => ({ text, tone: "warn" as const })),
      queries: [...queries.answered, ...queries.rest], holdouts: noHoldouts ? holdoutsDecisionLine(noHoldouts) : null, meanings: fieldMeaningLines(f, play), profile: profileLine(f, play), answers: answerLines(f, play), creates: gateACreates(f, play),
      suppression: unusedSuppressionLines(f, play), signalEvents: signalEventLines(f, play), notOnboarded: readinessWarning(f, play.client) || null, unreadable: pending.unreadable ?? null,
    },
  };
}

/** `opened` is the review whose hash the same screen prints; without it a pane shows the last steps read. */
export const gateBlock = (f: Factory, play: PlayState, gate: "A" | "B", opened?: Opened | null): GateBlock => buildGateBlock(gateFacts(f, play, gate, opened));

// ---------------------------------------------------------------------------------------------------------------------
// The block as lines, for a view to lay out

const TONES: Record<Severity, ReviewLine["tone"]> = { bad: "bad", warn: "warn", good: "good", info: undefined, dim: "dim" };
const sectionLines = (s: GateSection): ReviewLine[] => [{ text: s.title, tone: "heading" }, ...s.lines.map((l) => ({ text: `${"  ".repeat(1 + (l.indent ?? 0))}${l.text}`, tone: TONES[l.severity] }))];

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
export const gateReviewLines = (f: Factory, play: PlayState, gate: "A" | "B", opened?: Opened | null, { others = true } = {}): ReviewLine[] =>
  blockLines(gateBlock(f, play, gate, others ? opened : { ...opened, others }));

/** Gate B's lines from a report alone. */
export const gateBLines = (report: GateBReport): ReviewLine[] =>
  blockLines(buildGateBlock({ gate: "B", ref: "", where: null, report, goLive: { changes: [], problem: null }, measured: null, cost: null, overCap: [], got: null, owed: [], later: [], repsChanged: [], signals: [], trusts: null })).slice(1);
