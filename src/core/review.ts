import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { type Confirmed, confirmedChecks, confirmedCounts, confirmedInShort, confirmedLines, confirmedOpening, type Proof, stopTexts, type Weak } from "./confirmed.ts";
import { MOST_PLAN_LINES } from "./expected-stops.ts";
import { adviseOnCredits, costCapWarnings, creditEstimate, creditLines, creditsShort } from "./credits.ts";
import { clientDir, type Factory, loadClient } from "./factory.ts";
import { askLines, type GateAList, gateAList, riskLines } from "./gate-asks.ts";
import { acceptanceIds, acceptanceWhy, chosenForLater, gateArtifacts, gateBCoverage, gateBStandards, holdoutsCoveredByDecision, listedAfterGateA, loadApproval, type NotChecked, notCheckedLine, openDecisions, ownNumbers } from "./gates.ts";
import { holdoutsDecisionLine } from "./decisions.ts";
import { specLists, uncheckedNow } from "./held-lists.ts";
import { buildsFunction, pipelineFor } from "./pipeline.ts";
import { quoted } from "./printable.ts";
import { listPlays, type PlayRef, playDir, readEvents, refString } from "./play.ts";
import { ADVISED, splitAdvice } from "./advice.ts";
import { saysNoPastResults } from "./no-data.ts";
import { differencesReadOut } from "./plan-graph.ts";
import { isGateYes, linesOf, oneLine, quoteArg, rulingAnswers, visible } from "./reasons.ts";
import { type AudienceMap, AuditRecord, Contract, type PlayState, Verification } from "./schemas.ts";
import { cutId, type Debt, howMany, notApplied, titleOf } from "./audience-exclusions.ts";
import { exclusionOf } from "./audience-roles.ts";
import { audienceMapNotes, audienceMapWarnings, awaySays, groupsChanged, loadAudienceMap, mapElsewhere, mapLost, readAt, unanswered, unansweredSays } from "./audience-map.ts";
import { neverKey, optOutUnchecked, standing, todayOnlySays, usesRefused } from "./audience-opt-outs.ts";
import { overlapLines } from "./overlap.ts";
import { readinessWarning } from "./readiness.ts";
import { loadQuestions } from "./questions.ts";
import { meaningLines } from "./field-meaning-checks.ts";
import { humanAnswered } from "./requirements.ts";
import { exportCommands, resultsLine } from "./gate-b-ways.ts";
import { owedLines } from "./owed.ts";
import { readyFlag } from "./ready-reason.ts";
import { keptLine, leftoverSignals, recreateCommand, settleSignal, signalCommand, signalNow } from "./engine-signals.ts";
import { loadPrereqs, personTodos, reopenedTodos } from "./setup.ts";
import { SIGNAL_EVENT_TRIGGER, signalEventCommand } from "../clay/triggers.ts";
import { ledgerNotes, unreadLines } from "./ledger-notes.ts";
import { readLedger, signalEventRowIds } from "./ledger.ts";
import { standardApplies, standardsIn } from "./standards.ts";
import { needsSignalEvents } from "./verify-evidence.ts";
import { currentRulings, ruledOnFailure } from "./rulings.ts";
import { profileLine } from "./icp.ts";
import { underRuling } from "./blocked-build.ts";
import { wrongFields } from "./draft-reach.ts";
import { correctFunctions, sendBackCommand, testAgain } from "./untested.ts";
import { type DraftSteps, draftStepLines, draftSteps, staysOffLines } from "./gate-steps.ts";
import { madeEventRows, madeEventsNote, madeEventsText, testableCommand } from "./made-events.ts";
import { loadMadeEvents } from "./made-guard.ts";
import { personRowUses, TEST_ROWS_DIR } from "./test-rows.ts";
import { rebuildCommand } from "./freeze.ts";
import { readSnapshot, snapshotMismatch, snapshotOf } from "./snapshot.ts";
import { openDeclarations } from "./declarations.ts";
import { isAddress } from "./lookup-address.ts";
import { readOnlyCommand, WRONG_DECLARATION } from "./read-only-functions.ts";
import { declaredWriteSwitches, lateUses } from "./standard-constraints.ts";
import { goLiveClaims, goLiveLines, type GoLiveView, goLiveView, loadGoLive } from "./golive.ts";
import { audienceLines, namesNobody } from "./filter-words.ts";
import { recipeReviewEntries, rowAudienceIds } from "./audience-recipes.ts";
import { audienceLine, recordedAudiences } from "./live-audience.ts";
import { decidedSincePlan, sincePlanLines } from "./decided.ts";
import { audienceText, heldAudienceLines, planAudiencesSinceGateA } from "./plan-audiences.ts";
import { planQueryNotes, salesforceReads } from "./plan-queries.ts";
import { inClientsWorkspace } from "../clay/twin-world/index.ts";
import { ANSWERS_NOT_TESTED, audienceTable, PLAN_DEVIATIONS, planDescribesData, planSuppressionLists, section } from "./validate.ts";
import { planLeavesOut, publishedApplies, publishedHidden, savedNow } from "./leaves-out.ts";
import { readWorkspaceFacts } from "./workspace.ts";
import { keptRepsLine, leftSinceBuild, nothingHandedOff, repsChangedLine, repsGateLines, trustsListLine, whoGotRows } from "./play-reps.ts";
import { namedLines } from "./live-workflows.ts";
import { sendLines } from "./send-to.ts";
import { listTestText, nobodyCleared } from "./list-tests.ts";
import { suppressionListDrift, suppressionLists } from "./suppression.ts";

/**
 * What a person is approving at a gate, built from the engine's own records (the signed snapshot, the
 * validated verification.json, contract.json and audit.json, prereqs.json) and never from agent prose.
 * Every surface (gw show, the Herdr popup and viewer, the board) renders these lines; none re-derives them.
 */

export interface ReviewLine {
  text: string;
  tone?: "heading" | "dim" | "good" | "bad" | "warn";
  /** So many of its first characters are a line number and an indentation: a view keeps them as they are, and starts what it wraps under them. */
  lead?: number;
}

const MAX_EVIDENCE = 160;

/**
 * A line of the review as the person may see it. Agents, Clay and client files name the steps, tables, fields and
 * findings in it: a line break in one would forge a line of its own ("Audit (audit.json): pass"), an escape code
 * would repaint the terminal, and a bidi control would reorder the words. Applied to whole lines, where they are put together.
 */
function plainLine(text: string): string {
  const flat = visible(text);
  // Long padding would push the words after it onto a screen line of their own. The review indents by 6 at most.
  const indent = /^ {0,6}/.exec(flat)![0];
  return indent + flat.slice(indent.length).trimStart().replace(/ {4,}/g, " ");
}

/** An agent's file or message printed whole, such as spec.md in the gates popup: its own lines and spacing stay, escape codes and controls go. */
export function plainText(text: string): string {
  return text.split(/\r\n|\n/).map((l) => visible(l.replace(/^\t+/, (tabs) => "  ".repeat(tabs.length)))).join("\n");
}

/** How far `wrapReflow` sets what it wraps of such a line, so it stands under the line's own words. */
export const underLead = (l: ReviewLine): number | undefined => (l.lead ? l.lead - /^ */.exec(l.text)![0].length : undefined);

const plainLines = (lines: ReviewLine[]): ReviewLine[] => lines.map((l) => ({ ...l, text: `${visible(l.text.slice(0, l.lead ?? 0))}${plainLine(l.text.slice(l.lead ?? 0))}` }));

/** The longest to-do Gate A shows whole. A condition at its end is what the person has to see, so a longer one says where the rest is. */
const MAX_TODO = 1000;
/** Shows a play's to-do texts on one line each. */
export const todoText = (f: Factory, play: PlayRef) => (text: string): string => {
  const t = oneLine(text);
  return t.length <= MAX_TODO ? t : `${t.slice(0, MAX_TODO).trimEnd()}… (${t.length - MAX_TODO} more characters: read all of it before you approve, in ${relative(f.root, join(playDir(f, play), "prereqs.json"))} under "external")`;
};

/** Off while gateWarnings builds the same lines for a reader with no screen to fit. */
let shorten = true;

function cut(text: string, max = MAX_EVIDENCE): string {
  const t = oneLine(text);
  return shorten && t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function readOptional<T>(dir: string, file: string, parse: (raw: unknown) => T): { value: T | null; problem: string | null } {
  const p = join(dir, file);
  if (!existsSync(p)) return { value: null, problem: `${file} is missing` };
  try {
    return { value: parse(JSON.parse(readFileSync(p, "utf8"))), problem: null };
  } catch (e) {
    return { value: null, problem: `${file} is unreadable: ${cut((e as Error).message, 120)}` };
  }
}

/** The files the person should read before deciding, in the play folder, exactly those the gate's approval is bound to plus the rulings. */
export function gateReviewFiles(f: Factory, play: PlayState, gate: "A" | "B"): string[] {
  const dir = playDir(f, play);
  const bound = gateArtifacts(play.deliverable, gate).map((x) => x.replace(/\?$/, ""));
  const extra = play.deliverable !== "workflow" ? (gate === "A" ? ["needs-ruling.md"] : []) : gate === "A" ? ["requirements.json", "needs-ruling.md"] : ["audit.json", "workflow.built.mmd", "golive.md"];
  return [...new Set([...bound, ...extra])].filter((x) => existsSync(join(dir, x)));
}

/** Gate A: what approving creates in the client's Clay workspace, from prereqs.json. */
function gateACreates(f: Factory, play: PlayState): ReviewLine[] {
  if (play.deliverable !== "workflow") return [];
  let prereqs: ReturnType<typeof loadPrereqs>;
  try {
    prereqs = loadPrereqs(playDir(f, play));
  } catch (e) {
    return [{ text: `prereqs.json is unreadable: ${cut((e as Error).message, 160)}`, tone: "bad" }];
  }
  if (!prereqs) return [{ text: "prereqs.json is missing: Gate A cannot create anything until Plan writes it", tone: "bad" }];
  const names = (xs: { name: string }[]) => xs.map((x) => x.name).join(", ");
  const lines: ReviewLine[] = [{ text: "Approving Gate A creates, in the client's Clay workspace (prereqs.json):", tone: "heading" }];
  lines.push({ text: `  ${prereqs.fields.length} field${prereqs.fields.length === 1 ? "" : "s"}${prereqs.fields.length ? `: ${names(prereqs.fields)}` : ""}` });
  lines.push({ text: `  ${prereqs.audiences.length} saved audience${prereqs.audiences.length === 1 ? "" : "s"}${prereqs.audiences.length ? `: ${prereqs.audiences.map((a) => `${a.name}${a.role ? ` (${a.role})` : ""}${a.id ? ` [existing ${a.id}: not created; changed only with --update-audience]` : ""}`).join(", ")}` : ""}` });
  lines.push(...audienceReview(f, play, prereqs));
  if (prereqs.records.length) lines.push({ text: `  reads ${prereqs.records.length} named record${prereqs.records.length === 1 ? "" : "s"}: ${prereqs.records.map((r) => `${r.key}=${r.recordId}`).join(", ")}` });
  // What needs the person's yes (tables, duplicate fields, to-dos Build needs) is the list's (gate-asks.ts). Later to-dos
  // are listed here, so nothing a person owes comes as a surprise.
  const whole = todoText(f, play);
  const todos = personTodos(f, play);
  // Signals the engine creates once Gate A is approved: approving is what authorizes the exact create shown, paused.
  if (prereqs.signals.length) {
    const ref = `${play.client}/${play.id}`;
    const states = new Map(prereqs.signals.map((s) => [s.key, signalNow(f, play, s)]));
    const creates = [...states.values()].filter((x) => x.state === "none").length;
    lines.push({ text: creates ? `Approving also has the engine create ${prereqs.signals.length === 1 ? "this signal" : creates === prereqs.signals.length ? "these signals" : "the ones here that don't exist yet,"} paused, once, before Build (prereqs.json signals):` : "The signals this plan listens to (prereqs.json signals):", tone: "heading" });
    for (const s of prereqs.signals) {
      const now = states.get(s.key)!;
      const done = now.state === "same";
      const watched = ((s.input.segmentIds as unknown[]) ?? []).map((id) => String(id).replace(/^audience:/, "")).join(", ");
      lines.push({ text: `  ${s.key}: ${s.type} "${s.name}" watching ${watched}${s.schedule ? `, ${s.schedule}` : ""}${done ? " (already created)" : now.state === "kept" ? " (not created: you kept another signal for it)" : now.state === "changed" ? " (CHANGED since its signal was made)" : ""}`, tone: done ? "dim" : "warn" });
      // Whole, never cut: this is exactly what approving authorizes (prereqs.json is hashed into the approval).
      if (now.state === "none") lines.push({ text: `    ${signalCommand(s)}`, tone: "dim" });
      if (now.state === "unconfirmed") lines.push({ text: `    An earlier create of it may have reached Clay and was never confirmed, so approving doesn't send it again. Look in gw clay signals list; if it's there: gw todo done ${ref} ${s.key} --value "<its sig_ id>"`, tone: "warn" });
      if (now.state === "kept") lines.push({ text: `    The workflow listens to the one you kept, not to the one above. ${keptLine(f, play, s.key, now)}`, tone: "warn" });
      if (now.state !== "changed" && now.state !== "unknown") continue;
      if (!now.id && !now.trigger) {
        lines.push({ text: `    It is recorded done without a signal id, so gw can't tell whether you have one in Clay. If you don't, this clears that record, and approving creates it paused: ${recreateCommand(play, s.key)}`, tone: "warn" });
        lines.push({ text: `    If you do, name it for this plan: ${settleSignal(play, s.key, now).keep}`, tone: "warn" });
        continue;
      }
      const { keep, replace } = settleSignal(play, s.key, now);
      lines.push({ text: `    was: ${now.was ? signalCommand(now.was) : "nothing on file says which config its signal was made with"}`, tone: "warn" });
      lines.push({ text: `    now: ${signalCommand(s)}`, tone: "warn" });
      lines.push({ text: `    The old signal${now.id || now.trigger ? ` (${[now.id, now.trigger].filter(Boolean).join(", trigger ")})` : ""} is still in Clay, unchanged: gw never updates or deletes one. Approving is refused until you settle it, so nothing is made twice:`, tone: "warn" });
      lines.push({ text: `      keep the old one for this plan: ${keep}`, tone: "warn" });
      lines.push({ text: `      or delete it, and approving creates the new one paused: ${replace}`, tone: "warn" });
    }
    lines.push({ text: `  Its price is unknown until it's created: read it in Clay, then decide whether to resume it. Resuming spends and is yours alone (gw action ${ref} --confirm -- signals resume <its td_ id>); nothing resumes, updates or deletes it for you.`, tone: "dim" });
    lines.push({ text: "  If Clay holds the create for approval, that is one more Clay prompt (aar_…) to approve in Clay.", tone: "dim" });
  }
  for (const x of leftoverSignals(f, play, prereqs.signals)) {
    const label = [x.id, x.trigger].filter(Boolean).join(", trigger ");
    const drop = `gw action ${play.client}/${play.id} --confirm -- signals delete ${x.trigger ?? '"<its td_ id, from gw clay signals list>"'}`;
    lines.push({ text: `  ${x.beside ? `Another signal for ${x.key} (${label}) was made or recorded for this play, and the workflow doesn't listen to it.` : `An earlier plan's signal for ${x.key} (${label}) is not in this plan.`} If you haven't deleted it, it is still in Clay and stays as it is: ${drop}`, tone: "warn" });
  }
  const reopened = reopenedTodos(f, play);
  if (reopened.length) {
    lines.push({ text: `You recorded ${reopened.length === 1 ? "this" : "these"} for an earlier plan, and what ${reopened.length === 1 ? "it asks" : "they ask"} has changed, so ${reopened.length === 1 ? "it is" : "they are"} open again:`, tone: "heading" });
    for (const x of reopened) {
      lines.push({ text: `  ${x.key}: ${whole(x.what)}. Since then: ${whole(x.why)}`, tone: "warn" });
      lines.push({ text: `    if what you recorded still holds: gw todo done ${play.client}/${play.id} ${x.key}${x.value === null ? "" : ` --value ${quoteArg(x.value)}`}`, tone: "dim" });
    }
  }
  for (const x of todos.filter((x) => x.done && (x.neededBy === "build" || x.readAsLaunch) && !x.engine)) lines.push({ text: `  done: ${x.key}: ${whole(x.what)}${x.savedLists ? ` (lists saved: ${x.savedLists.join(", ")})` : ""}`, tone: "dim" });
  const moved = todos.filter((x) => x.readAsLaunch && !x.done);
  if (moved.length) lines.push({ text: `This plan put ${moved.length} to-do${moved.length === 1 ? "" : "s"} before Gate A or Build. Greenware reads ${moved.length === 1 ? "it" : "them"} as due before go-live: Build goes on without ${moved.length === 1 ? "it" : "them"}, and Gate B waits for ${moved.length === 1 ? "it" : "them"}.`, tone: "heading" });
  const later = todos.filter((x) => x.neededBy !== "build" && !x.engine && !(x.readAsLaunch && x.done));
  for (const x of later) lines.push({ text: `  later, for a person (${x.neededBy === "after_launch" ? "after go-live" : `needed by ${x.neededBy}`}): ${x.key}: ${whole(x.what)}${x.setting ? ` [setting ${x.setting.name}${x.required ? "" : ", optional"}; find it in ${whole(x.setting.where)}${x.done ? "; supplied" : ""}]` : ""}`, tone: "dim" });
  for (const x of personRowUses(playDir(f, play))) lines.push({ text: `  ${x.text}`, tone: x.warn ? "warn" : "dim" });
  // A suggestion, never a stop: undeclared, it counts as a write, and what needs a test through it reaches Gate B unproven.
  const open = openDeclarations(f, play);
  if (open.length) {
    const one = open.length === 1;
    lines.push({ text: `If ${one ? "this only reads" : "one of these only reads"}, say so. Greenware can't see everything ${one ? "it does" : "they do"}, so it counts ${one ? "it as a write and won't run a test through it" : "them as writes and won't run a test through them"}. Nothing waits for this. Say it only of one that changes nothing and sends nothing: ${WRONG_DECLARATION}.`, tone: "heading" });
    for (const x of open) {
      // Until Clay was asked, it isn't known whether one play is all it can hold for.
      const every = x.shown?.whole === true;
      lines.push(
        ...(x.ended ? [{ text: `  ${x.name === x.id ? "" : `${x.name}: `}${x.ended}.`, tone: "warn" as const }] : []),
        { text: `  ${x.name === x.id ? "" : `${x.name}: `}you'd vouch that ${x.shown?.vouch ?? "nothing in it sends or changes anything, as it is set up now"}. It holds ${isAddress(x.id) ? `for every play of ${play.client}, for this address only` : every ? `for every play of ${play.client}, until it changes in Clay` : "for this play, until Clay shows a change"}:` },
        { text: `  ${readOnlyCommand(play.client, x.id, every ? undefined : play.id)}`, tone: "warn" as const },
      );
    }
  }
  return lines;
}

/**
 * Gate A: a signal trigger's test dataset has no source of its own (GitHub #196), so say where its rows come from and
 * how a person adds their own.
 */
function signalEventLines(f: Factory, play: PlayState): ReviewLine[] {
  if (play.deliverable !== "workflow") return [];
  const dir = playDir(f, play);
  let prereqs: ReturnType<typeof loadPrereqs>;
  let required = false;
  try {
    prereqs = loadPrereqs(dir);
    if (!prereqs?.triggers.some((t) => t.type === SIGNAL_EVENT_TRIGGER)) return [];
    required = needsSignalEvents(f, play);
  } catch {
    return []; // an unreadable prereqs.json or contract.json is reported by its own gate lines
  }
  const ref = `${play.client}/${play.id}`;
  const type = prereqs.signals[0]?.type ?? "News";
  // A play whose only rows are signal events gets them from the engine (made-events.ts), golden records included.
  const golden = required ? standardsIn(dir).flatMap((s) => (standardApplies(existsSync(join(dir, "plan.md")) ? readFileSync(join(dir, "plan.md"), "utf8") : "", s.key) ? s.golden.map((g) => `${g.entityType} ${g.recordId}`) : [])) : [];
  const lines: ReviewLine[] = [
    {
      text: required
        ? `This plan listens to a signal, which has no test rows of its own. After Build, Greenware makes test events from real records in the audience it watches${golden.length ? `, your golden records included (${golden.join(", ")})` : ""}. Nothing waits for you, and making them starts and spends nothing.`
        : "This plan listens to a signal, which has no test rows of its own. After Build you can add real signal events to test that entry point:",
    },
    { text: `  ${required ? `To test on ${f.config.minRealRowsPerAssertion} or more events that really happened instead, add them after Build: ` : ""}${signalEventCommand(ref)}`, tone: required ? "dim" : undefined },
    { text: `  <file> holds one event or an array: [{"fields": {"recordId": 101, "domain": "…"}, "signal": {"type": "${type}", "…": "…"}}]`, tone: "dim" },
  ];
  return lines;
}

/** Where approving lands: the Clay mode and workspace this play runs against, which an approval is bound to. */
/** Lower case, punctuation as spaces, runs of space collapsed: "US + UK, 100-500" and "us + uk 100 500" compare equal. */
const words = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}+]+/gu, " ").trim();

/**
 * Each answer the person typed, next to the spec.md Assumptions line that cites it. The validator only checks the
 * spec names the question, so a spec can cite Q1 and still state the default the person overrode; the person checks
 * the two side by side, and a line that doesn't repeat their answer is flagged. The spec line is the agent's claim,
 * shown as such.
 */
function answerLines(f: Factory, play: PlayState): ReviewLine[] {
  let answers;
  try {
    answers = (loadQuestions(f, play)?.questions ?? []).filter(humanAnswered);
  } catch {
    return [];
  }
  if (!answers.length) return [];
  const specPath = join(playDir(f, play), "spec.md");
  const spec = existsSync(specPath) ? readFileSync(specPath, "utf8").split("\n") : [];
  const at = spec.findIndex((l) => l.trim() === "## Assumptions");
  const end = spec.findIndex((l, i) => i > at && /^## /.test(l));
  const assumptions = at < 0 ? [] : spec.slice(at + 1, end < 0 ? undefined : end);
  const planPath = join(playDir(f, play), "plan.md");
  const plan = existsSync(planPath) ? readFileSync(planPath, "utf8").split("\n") : null;
  const contract = readOptional(playDir(f, play), "contract.json", (raw) => Contract.parse(raw)).value;
  const ut = spec.findIndex((l) => l.trim() === ANSWERS_NOT_TESTED);
  const utEnd = spec.findIndex((l, i) => i > ut && /^## /.test(l));
  const untested = ut < 0 ? [] : spec.slice(ut + 1, utEnd < 0 ? undefined : utEnd);
  const lines: ReviewLine[] = [{ text: plan ? "Your answers, and how spec.md and plan.md say they apply them:" : "Your answers, and how spec.md says it applies them:", tone: "heading" }];
  for (const q of answers) {
    const cites = assumptions.filter((l) => new RegExp(`\\b${q.id}\\b`).test(l)).map((l) => l.trim().replace(/^[-*]\s*/, ""));
    const said = q.answer!.trim();
    lines.push({ text: `  ${q.id} you: ${cut(said)}${shorten ? "" : `  (asked: ${q.question.trim()})`}` });
    if (!cites.length) lines.push({ text: "     spec.md: doesn't cite it", tone: "bad" });
    for (const c of cites) {
      const repeats = words(c).includes(words(said));
      lines.push({ text: `     spec.md: ${cut(c)}${repeats ? "" : "  (doesn't repeat your answer: check it applies it)"}`, tone: repeats ? "dim" : "warn" });
    }
    if (plan) lines.push(...planAnswerLines(plan, q.id));
    if (contract) lines.push(...contractAnswerLines(contract, untested, q.id));
  }
  return lines;
}

/**
 * The contract.json assertions that test one answer (ORCHID-241), or the spec's reason it isn't tested. Verify
 * gives every assertion a verdict, so an answer cited here is tested before Gate B; an untested one is the person's
 * to accept now.
 */
function contractAnswerLines(contract: Contract, untested: string[], id: string): ReviewLine[] {
  const bound = contract.assertions.filter((a) => a.answers?.includes(id));
  if (bound.length) return bound.map((a): ReviewLine => ({ text: `     contract: ${a.id} [${a.kind}] ${cut(a.statement, 120)}`, tone: "dim" }));
  const reason = untested.find((l) => new RegExp(`\\b${id}\\b`).test(l));
  if (reason) return [{ text: `     contract: not tested: ${cut(reason.trim().replace(/^[-*]\s*/, ""))}  (Verify won't check this answer: accept that, or reject to have it tested)`, tone: "warn" }];
  return [{ text: "     contract: no assertion tests it", tone: "bad" }];
}

/**
 * The plan.md lines that cite one answered question (ORCHID-297), a line under "Deviations from your answers"
 * flagged as the plan not following the answer. Like the spec lines, they are the planner's claim, for the person to
 * check against what they said.
 */
function planAnswerLines(plan: string[], id: string): ReviewLine[] {
  const at = plan.findIndex((l) => l.trim() === PLAN_DEVIATIONS);
  const end = at < 0 ? -1 : plan.findIndex((l, i) => i > at && /^## /.test(l));
  const deviates = (i: number) => at >= 0 && i > at && (end < 0 || i < end);
  const cited = plan.flatMap((l, i) => (new RegExp(`\\b${id}\\b`).test(l) && !/^#/.test(l.trim()) ? [{ text: l.trim().replace(/^[-*|]\s*/, ""), i }] : []));
  if (!cited.length) return [{ text: "     plan.md: doesn't cite it", tone: "bad" }];
  return cited.map(({ text, i }): ReviewLine => (deviates(i)
    ? { text: `     plan.md deviates: ${cut(text)}  (the plan doesn't follow your answer: your ruling decides)`, tone: "bad" }
    : { text: `     plan.md: ${cut(text)}`, tone: "dim" }));
}

export function clayTarget(f: Factory, play: PlayState): string {
  const client = loadClient(f, play.client);
  const where = client.clayWorkspaceId ? `workspace ${client.clayWorkspaceId}${client.clayWorkspaceName ? ` ("${client.clayWorkspaceName}")` : ""}${client.clayWorkspaceConfirmed ? "" : " (not confirmed by a person)"}` : "no workspace pinned";
  return `Clay: ${f.config.clay === "live" ? "live (writes reach the client's real workspace)" : "twin (simulated; nothing reaches a real workspace)"} · ${where}`;
}

/**
 * Whom each audience names, whole and never cut: approving is what reaches these people, or leaves them out. The plan's
 * own audiences, the recipes it reuses, and any other saved audience its table cites by id.
 */
function audienceReview(f: Factory, play: PlayState, prereqs: NonNullable<ReturnType<typeof loadPrereqs>>): ReviewLine[] {
  const facts = readWorkspaceFacts(join(clientDir(f, play.client), "workspace.json"));
  const names = new Map(Object.values(facts?.fields ?? {}).flat().map((x) => [x.id, x.name]));
  const say = (who: string, role: string | undefined, filter: unknown): ReviewLine[] => (namesNobody(filter) ? [] : audienceLines(`${who}${role ? ` (${role})` : ""}`, role, filter, (id) => names.get(id)).map((text) => ({ text: `    ${text}` })));
  const lines = prereqs.audiences.flatMap((a) => say(a.name, a.role ?? a.key?.split(".")[1], a.filter));
  let reused: typeof prereqs.audiences = [];
  try {
    reused = recipeReviewEntries(f, play, prereqs);
  } catch (e) {
    lines.push({ text: `    ${(e as Error).message}`, tone: "bad" });
  }
  lines.push(...reused.flatMap((a) => say(`${a.name}, recipe ${a.key}`, a.role, a.filter)));
  const plan = join(playDir(f, play), "plan.md");
  const shown = new Set([...prereqs.audiences, ...reused].map((a) => a.id));
  for (const row of existsSync(plan) ? audienceTable(section(readFileSync(plan, "utf8"), "## Audiences")).rows : []) {
    for (const id of rowAudienceIds(row).filter((x) => !shown.has(x))) {
      shown.add(id);
      const live = Object.values(facts?.audiences ?? {}).flat().find((a) => a.id === id);
      const role = row.role.toLowerCase();
      if (live?.filter) lines.push(...say(`${live.name}, saved audience ${id}`, role, live.filter));
      else lines.push({ text: `    ${live?.name ?? "saved audience"} ${id} (${role}): gw can't read whom it names here; run gw client refresh ${play.client}, or look in Clay`, tone: "warn" });
    }
  }
  return lines;
}

/** Saved suppression lists the client has on disk that this no-Audiences plan didn't include (ORCHID-249). */
function unusedSuppressionLines(f: Factory, play: PlayState): ReviewLine[] {
  if (play.deliverable !== "workflow") return [];
  const dir = playDir(f, play);
  const plan = join(dir, "plan.md");
  if (!existsSync(plan) || !planDescribesData(dir)) return [];
  const saved = suppressionLists(f, play.client);
  if (!saved.length) return [];
  const used = planSuppressionLists(readFileSync(plan, "utf8"));
  const unused = saved.filter((n) => !used.includes(n));
  if (!unused.length) return [];
  return [{ text: `Saved suppression list${unused.length === 1 ? "" : "s"} not used by this plan: ${unused.join(", ")}${used.length ? ` (plan uses: ${used.join(", ")})` : ""}. Reject to Plan if this play should exclude them.`, tone: "warn" }];
}

/**
 * Which opt-out lists a play applies: by its spec at Gate A, and by what its steps hold and do at Gate B. Always said of a
 * function or routine; of a workflow, whose plan has them, at Gate B when it holds any. "Applies" is for a draft with no
 * path that lets anybody through whom the list didn't clear, and that contacts nobody at an address it didn't look up
 * (list-use.ts); each names the field that was looked up. Anything else "checks" it, with the step to
 * look at. Then what the test rows showed, with the ones it couldn't check apart: those are stopped too.
 */
function optOutListLines(f: Factory, play: PlayState, gate: "A" | "B"): ReviewLine[] {
  const fn = buildsFunction(play.deliverable);
  if (!fn && (gate === "A" || play.deliverable !== "workflow")) return [];
  const { snap } = gate === "B" ? readSnapshot(f, play) : { snap: null };
  const recorded = snap?.suppressionFrom === "steps";
  const saved = suppressionLists(f, play.client);
  const spec = fn ? specLists(f, play) : { lists: [], callers: [] };
  const lists = recorded || !fn ? Object.keys(snap?.suppressionHashes ?? {}).sort() : spec.lists;
  const unknown = recorded ? uncheckedNow(f, play.client, snap!) : [];
  if (!fn && !lists.length) return [];
  // Said also when nothing is asked about it: hidden steps with no saved list to compare them with are still not known.
  const hidden = recorded && !lists.length ? snap!.uncheckedLists ?? [] : unknown;
  const applies = (x: string) => (recorded && snap!.appliedLists && Object.hasOwn(snap!.appliedLists, x) ? snap!.appliedLists[x] : undefined);
  const still = (x: { reaches?: string[] }) => (x.reaches?.length ? [`people it stops still reach: ${x.reaches.map(quoted).join(", ")}`] : []);
  const loose = new Map(lists.flatMap((x): Array<[string, { why: string; node?: string; caller?: true; checked?: string[] }]> => {
    const kept = recorded ? snap!.onlyCheckedLists?.[x] : undefined;
    if (kept) return [[x, { ...kept, why: [kept.why, ...still(kept)].join("; ") }]];
    if (applies(x)) return [];
    if (!recorded && spec.callers.includes(x)) return [[x, { why: "The caller must stop everyone it isn't `clear` for: the function itself won't stop anyone", caller: true }]];
    // Built by an earlier gw: its spec or plan names the list, and nothing says what its steps do with it.
    return gate === "B" ? [[x, { why: `An earlier gw built it. Its list step lets people on when it has no email or domain to look up, and no record says what the later steps do. To build it so that it stops them: ${rebuildCommand(f, play, "human", "rebuild it with the current opt-out list step")}` }]] : [];
  }));
  const applied = lists.filter((x) => !loose.has(x));
  const others = saved.filter((x) => !lists.includes(x));
  const note = lists.length ? (others.length ? ` (also saved: ${others.join(", ")})` : "") : ` (${saved.length ? `saved: ${saved.join(", ")}` : "none saved"})`;
  const missing = lists.filter((x) => !saved.includes(x)).map((x) => `"${x}" isn't saved yet: gw client suppression ${play.client} ${x} --csv <file>`);
  const start = `Opt-out lists this ${fn ? "function" : "workflow"}`;
  const more = [...missing, ...hidden];
  const byField = (x?: { checked?: string[] }) => (x?.checked?.length ? `, by ${x.checked.join(" and ")}` : "");
  const said = (x: string) => [`${x}${byField(applies(x))}`, ...still(applies(x) ?? {})].join("; ");
  const plain = applied.filter((x) => said(x) === x);
  const named = applied.filter((x) => said(x) !== x);
  const first = plain.length ? [plain.join(", ")] : named.length ? [said(named.shift()!)] : [];
  const by = [...new Set(applied.flatMap((x) => applies(x)?.by ?? []))].sort().join(" or ");
  const tests = snap?.listTests;
  const counts = lists.flatMap((x): ReviewLine[] => {
    const text = listTestText(x, tests?.lists[x]);
    const none = tests && snap.listSteps?.[x] ? nobodyCleared(x, tests) : null;
    return [...(text ? [{ text }] : []), ...(none ? [{ text: none, tone: "warn" as const }] : [])];
  });
  const untested = (snap?.listTests?.untested ?? []).map((id) => quoted(snap!.draftNodes?.[id]?.name || id));
  return [
    ...(applied.length || !loose.size ? [{
      text: [`${start} applies: ${first[0] ?? (hidden.length ? "not known" : "none")}${note}`, ...more].join("; "),
      ...((saved.length && !lists.length) || more.length ? { tone: "warn" as const } : {}),
    }] : []),
    ...named.map((x) => ({ text: `${start} applies: ${said(x)}` })),
    ...(by ? [{ text: `Rows with no ${by}, or one that can't be read, are stopped too` }] : []),
    ...counts,
    ...(untested.length ? [{ text: `No test ran ${untested.join(" or ")}: only people an opt-out list stops get to ${untested.length === 1 ? "it" : "them"}` }] : []),
    ...[...loose].map(([name, x], i) => ({
      // The first line says the rest too, when no list is applied; the command is always last.
      text: [`${start} checks: ${name}${byField(x)}${i || applied.length ? "" : note}`, x.why, ...(i || applied.length ? [] : more), ...(x.node && !x.caller ? [`Look at it: gw clay --client ${play.client} workflows nodes get ${snap!.workflowId} ${x.node}`] : [])].join(". "),
      tone: "warn" as const,
    })),
  ];
}

/** What Build or a live run could find out late about the plan's CRM queries (ORCHID-776), one line each. */
/** `answered` is a person's answer the query goes against, which stands near the top. */
function queryLines(f: Factory, play: PlayState): { answered: ReviewLine[]; rest: ReviewLine[] } {
  if (play.deliverable !== "workflow") return { answered: [], rest: [] };
  const reads = salesforceReads(readLedger(f, play.client).calls, refString(play), f.config.clay);
  const { answered, ...rest } = inClientsWorkspace(f, play.client, () => planQueryNotes(playDir(f, play), f.config.clay, reads));
  const lines = (texts: string[]) => texts.map((text) => ({ text, tone: "warn" as const }));
  return { answered: lines(answered ? [answered] : []), rest: lines(Object.values(rest)) };
}

/** Each exclusion the client's map knows and this plan doesn't apply, from the map and the plan as they are now, with how many that is. */
function notLeftOut(f: Factory, play: PlayState, map: AudienceMap, gate: "A" | "B"): string[] {
  if (!existsSync(join(playDir(f, play), "plan.md"))) return [];
  const applied = planLeavesOut(f, play, savedNow(f, play.client, map));
  const again = (d: { key: string }) => `gw reject ${play.client}/${play.id} --gate ${gate} --to plan --comment "leave out ${d.key}"`;
  const debts = notApplied(map, applied);
  const refused = usesRefused(map, applied);
  return [
    ...(refused ? [`Clay refuses a filter this plan leaves people out by, so it leaves nobody out by it. To plan it again without: ${again({ key: refused.length ? refused.join(" and ") : "nobody by the filter Clay refuses" })}`] : []),
    ...debts.map((d) =>
      d.why ? `this play may reach ${howMany(d)} in ${titleOf(d.entry)}; the plan says why: ${d.why}`
      : d.today ? `this plan leaves out only the values ${d.today.join(" and ")} has today, so whoever gets one added later is contacted. To leave them out too: ${again(d.entry)}`
      : `this plan doesn't leave out ${titleOf(d.entry)}: ${howMany(d)}. To leave them out: ${again(d.entry)}`,
    ),
  ];
}
/**
 * The client's plays past Gate A that may reach somebody a person agreed has opted out, and don't say why. A published one goes
 * on sending by what was published, whatever plan was written since. `refused`: those of them whose filter Clay refuses now.
 * `today`: those that miss nobody yet, but leave out only the values a dropdown had when they were planned. `others`: those that
 * left out another group by a saved audience that is deleted, by that group's name.
 */
export interface PlaysBehind {
  published: string[];
  pastGateA: string[];
  refused: string[];
  today: string[];
  others: Record<string, string[]>;
  /** Those nobody can judge: no person has said here who opted out, or whom the published version leaves out isn't on this machine. */
  cantTell: string[];
}
export function playsWithoutOptOuts(f: Factory, clientId: string): PlaysBehind {
  const map = loadAudienceMap(f, clientId);
  const found: PlaysBehind = { published: [], pastGateA: [], refused: [], today: [], others: {}, cantTell: [] };
  // One that can't be read here, or is of another workspace, tells nothing of any play.
  const blind = map ? map.away !== undefined : mapElsewhere(f, clientId) !== null;
  if (!map && !blind) return found;
  const saved = savedNow(f, clientId, map);
  for (const p of listPlays(f, clientId)) {
    if (p.deliverable !== "workflow" || p.status === "retired") continue;
    const order = pipelineFor(p.deliverable).map((s) => s.id);
    const live = existsSync(join(playDir(f, p), "published.json"));
    if (!live && order.indexOf(p.stage) <= order.indexOf("gate_a")) continue;
    const ref = `${p.client}/${p.id}`;
    const was = live ? publishedApplies(playDir(f, p), saved) : null;
    // Published before that was recorded: its plan is what went live, unless it is being planned again.
    const again = live && !was && p.status !== "done" && order.indexOf(p.stage) < order.indexOf("publish");
    const unknown = `${ref} (${live ? "published" : "past Gate A"})`;
    if (!map || blind || (live && !was && (again || !existsSync(join(playDir(f, p), "plan.md"))) && publishedHidden(playDir(f, p)))) {
      found.cantTell.push(unknown);
      continue;
    }
    if (!was && !again && !existsSync(join(playDir(f, p), "plan.md"))) {
      if (unanswered(map)) found.cantTell.push(unknown);
      continue;
    }
    const applied = was ?? (again ? { filters: [], lists: [], leftIn: [] } : planLeavesOut(f, p, saved));
    const missed = notApplied(map, applied).filter((d) => !d.why && d.entry.state === "confirmed");
    const debts = missed.filter((d) => exclusionOf(d.entry.key) === "never_contact");
    const refused = usesRefused(map, applied);
    const gone = new Set((applied.gone ?? []).map((x) => x.id));
    for (const d of missed) if (!debts.includes(d) && d.missing.some(({ cut }) => gone.has(cut.was ?? cutId(cut)))) (found.others[titleOf(d.entry)] ??= []).push(`${ref} (${live ? "published" : "past Gate A"})`);
    if (refused) found.refused.push(ref);
    if (refused || debts.some((d) => !d.today)) found[live ? "published" : "pastGateA"].push(ref);
    else if (debts.length) found.today.push(ref);
    // What a reading of Clay proposes settles nothing: only a person's answer ends it.
    else if (unanswered(map)) found.cantTell.push(unknown);
  }
  return found;
}
/** The same in words, without the play whose own gate says it. */
export function behindSays({ published, pastGateA, refused, today, others, cantTell }: PlaysBehind, own?: string): string[] {
  const named = (refs: string[]) => refs.filter((x) => x !== own).join(", ");
  const which = named(refused.map((x) => `${x} (${published.includes(x) ? "published" : "past Gate A"})`).filter((x) => !own || !x.startsWith(`${own} (`)));
  const unknown = cantTell.filter((x) => !own || !x.startsWith(`${own} (`));
  const [live, built] = [named(published.filter((x) => !refused.includes(x))), named(pastGateA.filter((x) => !refused.includes(x)))];
  return [
    ...(unknown.length ? [`Greenware can't tell whether ${unknown.length === 1 ? "this play leaves" : "these plays leave"} out everyone who opted out: ${unknown.join(", ")}. A published one goes on sending meanwhile.`] : []),
    ...(which ? [`Clay refuses a filter that these plays leave people out by, so they leave nobody out by it: ${which}.`] : []),
    ...(live ? [`Published and still sending to people who opted out, because what was published doesn't leave them all out: ${live}.`] : []),
    ...(built ? [`Past Gate A with a plan that doesn't leave out everyone who opted out: ${built}. Gate B names whom, with the command that plans it again.`] : []),
    ...Object.entries(others).flatMap(([group, refs]) => {
      const left = refs.filter((x) => !own || !x.startsWith(`${own} (`));
      return left.length ? [`No longer leaving out all of ${group}, because a saved audience they used for it is no longer in Clay: ${left.join(", ")}.`] : [];
    }),
    ...(named(today) ? [`Leaving out only the values a field had when they were planned, so whoever gets one added later is contacted: ${named(today)}.`] : []),
  ];
}

/**
 * What both gates say of the client's audience map: first of all (tone "bad") whom a person agreed to leave out and is no
 * longer, with the plays that concerns; then every group it says to leave out and this play's plan doesn't, with the reject
 * command for that gate, whose later values aren't covered, and when Clay was read. The map can have changed since the plan
 * was approved, so Gate B says it again.
 */
export function notLeftOutLines(f: Factory, play: PlayState, gate: "A" | "B"): ReviewLine[] {
  if (play.deliverable !== "workflow") return [];
  const line = (text: string, tone: "warn" | "dim" | "bad" = "warn"): ReviewLine => ({ text: `Audience map: ${text}`, tone });
  try {
    const map = loadAudienceMap(f, play.client);
    const elsewhere = map ? null : mapElsewhere(f, play.client);
    const own = `${play.client}/${play.id}`;
    const others = () => behindSays(playsWithoutOptOuts(f, play.client), own).map((x) => line(x));
    if (!map) return elsewhere ? [line(`${elsewhere} (gw client audience map ${play.client})`), ...others()] : [];
    // Nobody to name isn't nobody missed: both gates say that they can't tell, and what makes it known.
    if (map.away) return [line(`${awaySays(map)}. Until then nothing shows whom this play fails to leave out`), ...others(), line(readAt(map), "dim")];
    const o = map.optOuts;
    const [lost, ...alsoLost] = mapLost(map);
    // What a new reading of Clay found, before anybody has answered it.
    const behind = lost || unanswered(map) || map.entries.some((e) => exclusionOf(e.key) && e.parts?.some((p) => p.cut.was)) || (o?.settled && standing(o).news.some((x) => !x.unread)) ? behindSays(playsWithoutOptOuts(f, play.client), gate === "B" ? own : undefined) : [];
    const unread = map.entries.find((e) => neverKey(e.key) && e.flag?.kind === "unread")?.flag?.says ?? (o ? optOutUnchecked(o) : null);
    return [
      ...(lost ? [line([`${lost} (gw client audience map ${play.client}).`, ...behind].join(" "), "bad"), ...alsoLost.map((x) => line(`${x} (gw client audience map ${play.client}).`, "bad"))] : behind.map((x) => line(x))),
      ...(gate === "B" && unanswered(map) ? [line(`${unansweredSays(map)} (gw client audience map ${play.client})`)] : []),
      ...(gate === "B" && unread ? [line(`Never contact: ${unread}`)] : []),
      ...(gate === "B" ? groupsChanged(map).map((x) => line(x)) : []),
      ...[...notLeftOut(f, play, map, gate), ...(o ? todayOnlySays(o) : [])].map((x) => line(x)),
      line(readAt(map), "dim"),
    ];
  } catch (e) {
    return [line((e as Error).message)];
  }
}

/** What Gate B's short screen says while nobody has said here who opted out: only a red line is counted there. */
function optOutsInShort(f: Factory, play: PlayState): string[] {
  if (play.deliverable !== "workflow") return [];
  const map = loadAudienceMap(f, play.client);
  if (map ? map.away : mapElsewhere(f, play.client)) return ["who opted out can't be told here"];
  return map && unanswered(map) ? ["who opted out isn't settled"] : [];
}

/**
 * Who the client says must be left out, before a plan that may contact anybody is approved: a gap or a changed audience in
 * its audience map (ORCHID-746). A client with no map is told so only where real people are at stake.
 */
function audienceMapLines(f: Factory, play: PlayState): ReviewLine[] {
  if (play.deliverable !== "workflow") return [];
  const next = `gw client audience map ${play.client}`;
  let said: string[];
  try {
    const map = loadAudienceMap(f, play.client);
    if (map ? map.away : mapElsewhere(f, play.client)) return notLeftOutLines(f, play, "A");
    if (map) {
      return [
        ...audienceMapWarnings(map).filter((text) => !mapLost(map).includes(text)).map((text): ReviewLine => ({ text: `Audience map: ${text} (${next})`, tone: "warn" })),
        ...notLeftOutLines(f, play, "A"),
        ...audienceMapNotes(map).map((text): ReviewLine => ({ text: `Audience map: ${text}`, tone: "dim" })),
      ];
    }
    said = f.config.clay === "live" ? ["Who is already a customer and who must never be contacted aren't confirmed: this client has no audience map"] : [];
  } catch (e) {
    said = [(e as Error).message];
  }
  return said.map((text) => ({ text: `Audience map: ${text} (${next})`, tone: "warn" }));
}

/** What the plan checks on the client's rules and field meanings leave to a person: a departure, or something gw can't tell (ORCHID-763). */
function fieldMeaningLines(f: Factory, play: PlayState): ReviewLine[] {
  try {
    const dir = playDir(f, play);
    return [...meaningLines(dir), ...lateUses(dir)].map((text): ReviewLine => ({ text, tone: "warn" }));
  } catch (e) {
    return [{ text: `The client's rules and field meanings can't be read for this play: ${(e as Error).message}`, tone: "warn" }];
  }
}

/** What Gate A needs from the person: the one list every view and the refusal share (gate-asks.ts). */
function listLines(f: Factory, play: PlayState, list: GateAList | string): ReviewLine[] {
  if (typeof list === "string") return [{ text: `What approving needs from you can't be listed: ${list}`, tone: "bad" }];
  // The risks and what holds every row stand at the top of the review.
  const lines = askLines(list, true);
  const own = ownNumbers(openDecisions(f, play));
  return own ? [{ text: `${own.why}.`, tone: "warn" }, ...lines] : lines;
}

/** What the person chose at Gate A for after go-live, so it isn't forgotten once this version works. */
export function laterLines(f: Factory, play: PlayState): ReviewLine[] {
  const later = chosenForLater(f, play);
  return later.length ? [{ text: "You chose these at Gate A for after go-live. This version doesn't do them:", tone: "heading" }, ...later.map((text): ReviewLine => ({ text: `  ${text}` }))] : [];
}

/** Gate A of a play that went back to Plan by itself: why the person sees it again. What was kept of their earlier approval is on the list. */
const replannedLines = (play: PlayState): ReviewLine[] => (play.replanned?.unseen ? [{ text: play.replanned.why, tone: "warn" }] : []);

/**
 * What a gate shows. `opened` is what the review whose hash the same screen prints was read with (reviewGate): Gate A's
 * list, and Gate B's steps. Without it a pane shows the last list read.
 * `planLines`: the most lines of the plan about a declared stop it shows; for more, it says where to read them.
 * `others`: false leaves out what changes without this play: the client's other plays (overlap.ts), its decisions (decided.ts) and the records its audiences hold.
 */
export function gateReviewLines(f: Factory, play: PlayState, gate: "A" | "B", opened?: { list?: GateAList | null; steps?: DraftSteps } | null, { others = true, planLines = MOST_PLAN_LINES } = {}): ReviewLine[] {
  const late = others ? sincePlanLines(f, play, gate) : [];
  const ledger = ledgerNotes(f, play).map((text): ReviewLine => ({ text, tone: "bad" }));
  const named = (at: "A" | "B") => (play.deliverable === "workflow" ? namedLines(f, play, at).map((text): ReviewLine => ({ text, tone: "warn" })) : []);
  const target: ReviewLine = { text: clayTarget(f, play), tone: f.config.clay === "live" ? "warn" : "dim" };
  const cost = creditLines(f, play, gate).map((text): ReviewLine => ({ text, tone: /^signal:/.test(text) ? "warn" : undefined }));
  if (gate === "A") {
    const notOnboarded = readinessWarning(f, play.client);
    const noHoldouts = holdoutsCoveredByDecision(f, play);
    let shown: GateAList | string;
    try {
      shown = opened?.list ?? gateAList(f, play);
    } catch (e) {
      shown = cut((e as Error).message, 200);
    }
    // A risk stands before everything; that the plan names none is no reason to push the workspace down.
    const risks = typeof shown === "string" ? [] : riskLines(shown);
    const none = typeof shown !== "string" && shown.risksSaid === "none";
    // First of all: what leaves every row with nobody is never a footnote.
    const lead = nothingHandedOff(f, play).map(({ text }): ReviewLine => ({ text: visible(text), tone: "bad" }));
    const reps = repsGateLines(f, play).map((text): ReviewLine => ({ text, tone: "warn" }));
    const queries = queryLines(f, play);
    const profile = profileLine(f, play);
    const opted = audienceMapLines(f, play);
    return plainLines([...ledger, ...opted.filter((l) => l.tone === "bad"), ...late, ...lead, ...replannedLines(play), ...named("A"), ...(none ? [] : risks), ...reps, target, ...(none ? risks : []), ...cost, ...optOutListLines(f, play, "A"), ...(play.deliverable === "workflow" ? sendLines(f, play, "A") : []), ...queries.answered, ...(profile ? [{ text: profile.text, tone: profile.warn ? ("warn" as const) : undefined }] : []), ...(noHoldouts ? [{ text: holdoutsDecisionLine(noHoldouts), tone: "warn" as const }] : []), ...answerLines(f, play), ...gateACreates(f, play), ...unusedSuppressionLines(f, play), ...fieldMeaningLines(f, play), ...queries.rest, ...signalEventLines(f, play), ...opted.filter((l) => l.tone !== "bad"), ...(others ? overlapLines(f, play) : []), ...(notOnboarded ? [{ text: notOnboarded, tone: "warn" as const }] : []), ...listLines(f, play, shown)]);
  }
  const report = gateBReport(f, play, opened?.steps);
  const trusts = trustsListLine(f, play);
  const got = play.deliverable === "workflow" ? whoGotRows(f, play) : null;
  // What was confirmed comes before everything else a person reads here (ORCHID-782); only a ledger that isn't whole and people who opted out and are no longer left out (ORCHID-746) come first.
  // Then that nobody was handed anything, then what is newer than the plan (ORCHID-766).
  const opted = notLeftOutLines(f, play, "B");
  const opening = confirmedOpening(f, play).length;
  const confirmed = confirmedLines(f, play).map((text, i): ReviewLine => ({ text, tone: i ? (i < opening ? "warn" : undefined) : report.confirmed?.by.records.length ? "heading" : "warn" }));
  // Straight after the questions it answers. Its warnings are the questions, so no line of it counts as one more.
  const asked = stopTexts(f, play, planLines);
  // Approved at Gate A by an older gw: Gate B refuses it, so that is said before what was built (gw show has each check).
  const listed = listedAfterGateA(f, play);
  const replan: ReviewLine[] = listed ? [{ text: `Can't be published as planned: the plan compares with a list. To plan it again: ${listed.command}`, tone: "bad" }] : [];
  const gotLine: ReviewLine[] = got ? [{ text: got.text, ...(got.tone ? { tone: got.tone } : {}) }] : [];
  return [...plainLines([...ledger, ...opted.filter((l) => l.tone === "bad"), ...confirmed, ...asked, ...(got?.tone === "bad" ? gotLine : []), ...late, ...replan, ...(got?.tone === "bad" ? [] : gotLine), ...owedLines(f, play), ...opted.filter((l) => l.tone !== "bad"), ...laterLines(f, play), ...named("B"), ...repsChangedLines(f, play), ...(trusts ? [{ text: trusts, tone: "warn" as const }] : []), target, ...cost, ...optOutListLines(f, play, "B"), ...sendLines(f, play, "B"), ...exportCommands(f, play).map((x): ReviewLine => ({ text: resultsLine(x, false) })), ...(others ? overlapLines(f, play) : [])]), ...gateBLines(report), ...plainLines(others ? heldAudienceLines(f, play) : [])];
}

/** That the client's rep list changed after this play was built, and which files stay out of git because they name a rep, for Gate B and wherever a published play is shown. */
export function repsChangedLines(f: Factory, play: PlayState): ReviewLine[] {
  const text = repsChangedLine(f, play);
  const kept = keptRepsLine(f, play);
  return [...(text ? [{ text, tone: "warn" as const }] : []), ...(kept ? [{ text: kept }] : [])];
}

/** `ledgerNotes` in a few words. */
function ledgerInShort(f: Factory, play: PlayState): string[] {
  const unread = unreadLines(f, play.client) !== null;
  return [...(ledgerNotes(f, play).length > (unread ? 1 : 0) ? ["the ledger isn't whole"] : []), ...(unread ? ["part of the ledger can't be read"] : [])];
}

/**
 * For a small screen, beside the prompt: what approving does (gateSummary, shorter), and what must be seen before anybody approves.
 * Long lists are counted; the review above names them.
 */
export function gateInShort(f: Factory, play: PlayState, gate: "A" | "B", steps?: DraftSteps): { does: string; warnings: string[] } {
  const client = loadClient(f, play.client);
  const s = (n: number) => (n === 1 ? "" : "s");
  const cost = creditEstimate(f, play);
  const does = [...(cost ? [creditsShort(cost).replace(/ \(.*\)$/, "")] : [])];
  const warnings: string[] = [];
  const where = [`${f.config.clay} Clay`, client.clayWorkspaceId ?? "no workspace"];
  if (f.config.clay === "live" && !client.clayWorkspaceConfirmed) warnings.push("no person confirmed the workspace");
  const { decisions } = decidedSincePlan(f, play, gate);
  const late = decisions.filter((d) => !d.contractOnly).map((d) => d.key);
  const unsure = decisions.filter((d) => d.contractOnly).map((d) => d.key);
  const plural = (keys: string[]) => `the client's ${keys.length === 1 ? "decision" : "decisions"} ${keys.join(", ")}`;
  if (late.length) warnings.push(`not in this play: ${plural(late)}, which the plan was made without`);
  if (unsure.length) warnings.push(`maybe not in the contract: ${plural(unsure)}, new since Spec started`);
  if (gate === "A" || (play.deliverable !== "workflow" && !buildsFunction(play.deliverable))) {
    try {
      const p = play.deliverable === "workflow" ? loadPrereqs(playDir(f, play)) : null;
      if (p) does.push(`creates ${p.fields.length} field${s(p.fields.length)} and ${p.audiences.length} audience${s(p.audiences.length)}${p.signals.length ? `, then ${p.signals.length} signal${s(p.signals.length)}` : ""}`);
    } catch {
      warnings.push("prereqs.json is unreadable");
    }
    const marked = play.deliverable !== "workflow" ? 0 : gateReviewLines(f, play, gate).filter((l) => (l.tone === "warn" || l.tone === "bad") && !l.text.startsWith("Clay: ")).length;
    if (marked) warnings.push(`${marked} warning${s(marked)} in the review`);
    else warnings.push(...ledgerInShort(f, play));
  } else {
    warnings.push(...ledgerInShort(f, play));
    const r = gateBReport(f, play, steps);
    const missed = r.counts.failed + r.counts.unverified;
    const oneWay = r.goLive?.doors.filter((x) => x.door === "one-way").length ?? 0;
    const wrong = r.mismatches.length + r.problems.length;
    if (r.publishesSnapshotId) does.push(`publishes snapshot ${r.publishesSnapshotId}`);
    const over = costCapWarnings(f, play).map((x) => x.split(":")[0]!);
    if (over.length) warnings.push(`over a cost cap: ${over.slice(0, 4).join(", ")}${over.length > 4 ? ` and ${over.length - 4} more` : ""}`);
    if (missed) warnings.push(`${missed} of ${r.assertions.length} checks didn't pass${r.counts.failed ? ` (${r.counts.failed} failed)` : ""}`);
    if (r.confirmed) warnings.push(...confirmedInShort(r.confirmed));
    if (r.audit && r.audit.verdict !== "pass") warnings.push("the audit asks for changes");
    warnings.unshift(...optOutsInShort(f, play));
    if (notLeftOutLines(f, play, "B").some((l) => l.tone === "bad")) warnings.unshift("people you agreed to leave out no longer are");
    if (oneWay) warnings.push(`${oneWay} go-live edit${s(oneWay)} can't be taken back`);
    const audiences = planAudiencesSinceGateA(f, play);
    warnings.push(...audiences.filter((x) => x.moved && x.atGateA !== null).map(audienceText));
    if (audiences.some((x) => !x.counted)) warnings.push(audiences.some((x) => x.counted) ? "some of the plan's audiences aren't counted since Gate A" : "the plan's audiences aren't counted since Gate A");
    const listed = r.draftSteps;
    if (listed?.off?.length) warnings.unshift(offInShort(listed));
    if (listed?.steps.length) warnings.push(`${listed.steps.length} step${s(listed.steps.length)} not proven by a test${listed.steps.some((x) => x.began || x.moved || x.changed) ? ", CHANGED since tested" : ""}`);
    if (listed?.missing?.length) warnings.push(`Clay gave no answer about ${listed.missing.join(", ")}`);
    const handed = play.deliverable === "workflow" ? whoGotRows(f, play)?.short : null;
    if (handed) warnings.push(handed);
    if (r.sentToBuild.length) warnings.push(`${r.sentToBuild.length} fix${r.sentToBuild.length === 1 ? "" : "es"} not confirmed`);
    if (wrong) warnings.push(`${wrong} problem${s(wrong)} in the records`);
  }
  return { does: plainLine([...does, ...where].join(" · ")), warnings: warnings.map(plainLine) };
}

/** That steps stay off, for a line with no room for which: the review's first lines name them. */
const offInShort = (d: DraftSteps): string => (d.idle?.length === 0 ? "nothing will be sent or written after publishing" : `${d.off!.length} step${d.off!.length === 1 ? " stays" : "s stay"} off after publishing`);

/** What a yes at Gate A covers with no question about it. The list shows it under its own headings, not as warnings. */
function unasked(f: Factory, play: PlayState, opened?: GateAList | null): string[] {
  let list: GateAList;
  try {
    list = opened ?? gateAList(f, play);
  } catch {
    return []; // the review says why the list can't be read
  }
  return [...list.accepts.map((x) => `Approving also accepts: ${x.what}`), ...(list.settled?.lines ?? []).map((x) => `Not asked, because the plan keeps the answer from Clarify: ${x}`), ...list.kept.map((x) => `Kept from an earlier approval: ${x.text}`)];
}

/**
 * Every line of the gate's review that warns, whole and all of them: what `gw show` marks and shortens, for whoever
 * explains the gate from `--json`. One that hangs under a plain line ("no assertion tests it") carries that line first.
 */
export function gateWarnings(f: Factory, play: PlayState, gate: "A" | "B", opened?: Parameters<typeof gateReviewLines>[3]): string[] {
  shorten = false;
  try {
    const lines = gateReviewLines(f, play, gate, opened);
    const indent = (l: ReviewLine) => l.text.length - l.text.trimStart().length;
    const warned = lines.flatMap((l, i) => {
      if (l.tone !== "warn" && l.tone !== "bad") return [];
      const over = lines.slice(0, i).reverse().find((x) => indent(x) < indent(l));
      return [`${over && !over.tone ? `${over.text.trim()} · ` : ""}${l.text.trim()}`];
    });
    return gate === "A" ? [...warned, ...unasked(f, play, opened?.list)] : warned;
  } finally {
    shorten = true;
  }
}

/** One line saying what approving the gate commits to: for a confirm step, where a person decides on a single keystroke's worth of context. */
export function gateSummary(f: Factory, play: PlayState, gate: "A" | "B", steps?: DraftSteps): string {
  const parts: string[] = [`${f.config.clay} Clay`, loadClient(f, play.client).clayWorkspaceId ?? "no workspace"];
  const e = creditEstimate(f, play);
  if (e) parts.push(creditsShort(e));
  if (gate === "A") {
    const lead = nothingHandedOff(f, play);
    if (lead.length) parts.unshift(`nothing is handed off without: ${lead.map((x) => x.key).join(", ")}`);
    try {
      const p = play.deliverable === "workflow" ? loadPrereqs(playDir(f, play)) : null;
      if (p) parts.push(`creates ${p.fields.length} field${p.fields.length === 1 ? "" : "s"} and ${p.audiences.length} audience${p.audiences.length === 1 ? "" : "s"}${p.signals.length ? `, then ${p.signals.map((s) => s.key).join(" and ")} paused` : ""}${p.existingTables.length ? `, uses ${p.existingTables.join(" and ")}` : ""}`);
    } catch {
      parts.push("prereqs.json is unreadable");
    }
    return plainLine(parts.join(" · "));
  }
  const got = play.deliverable === "workflow" ? whoGotRows(f, play)?.short : null;
  if (got) parts.unshift(got);
  const r = gateBReport(f, play, steps);
  if (r.publishesSnapshotId) parts.push(`publishes snapshot ${r.publishesSnapshotId}`);
  if (r.confirmed) parts.unshift(confirmedOpening(f, play).join(" ").replace(/\.$/, ""));
  const open = r.assertions.filter((a) => a.status !== "passed" && a.status !== "step_tested").map((a) => a.id);
  if (open.length) parts.push(`not passed: ${open.join(", ")}`);
  if (r.audit) parts.push(`audit: ${r.audit.verdict === "pass" ? "pass" : "changes requested"}`);
  const oneWay = r.goLive?.doors.filter((d) => d.door === "one-way").length ?? 0;
  if (oneWay) parts.push(`${oneWay} one-way go-live edit${oneWay === 1 ? "" : "s"} (can't be taken back)`);
  const listed = r.draftSteps;
  if (listed?.off?.length) parts.push(offInShort(listed));
  // Read from Clay a moment ago, so what is new since the pane was drawn is said here, next to the word to type.
  if (listed?.steps.length) parts.push(`${listed.steps.length} step${listed.steps.length === 1 ? "" : "s"} not proven by a test${listed.steps.some((s) => s.began || s.moved || s.changed) ? ", CHANGED since tested" : ""} (see the Review tab)`);
  if (listed?.missing?.length) parts.push(`Clay gave no answer about ${listed.missing.join(", ")}`);
  if (r.mismatches.length || r.problems.length) parts.push(`${r.mismatches.length + r.problems.length} record problem${r.mismatches.length + r.problems.length === 1 ? "" : "s"} (see the Review tab)`);
  return plainLine(parts.join(" · "));
}

export interface GateBAssertion {
  id: string;
  statement: string | null;
  /** The person's Clarify answers this assertion tests (contract.json `answers`). */
  answers: string[];
  kind: string | null;
  /** step_tested: a test of that step alone, on made-up inputs; never a pass on real records (ORCHID-782). */
  status: "passed" | "step_tested" | "failed" | "unverified";
  /** What it rests on, as `confirmed` counts it; a cost cap has none. */
  by?: Proof;
  /** What simulated Clay assumed in the steps its rows went through. */
  assumptions?: string[];
  /** Why what it rests on couldn't be read. */
  unread?: string;
  evidence: string;
  rowIds: string[];
  fix?: string;
  needsHuman: boolean;
  /** A person has ruled on it: on this very failure, or, once it passes, on the one they sent back. */
  ruled?: boolean;
}

export interface GateAComment {
  decision: "approved" | "rejected" | "reopened";
  at: string;
  /** Their own words. */
  text: string;
  /** What an assistant had advised and they agreed to, in its words. */
  advice?: string;
  /** Approved with `--as-is`: words that aren't a ruling changed nothing. */
  asIs?: boolean;
  /** Assertions that test an answer (`Q1: …`) the comment gives. */
  testedBy: string[];
}

/** An approval that only says yes, or that there are no past results: nothing in it could be tested or missing from the draft. */
const onlyYes = (comment: string): boolean => linesOf(comment).every((l) => isGateYes(l, "A") || saysNoPastResults(l));

/**
 * Every comment a person made at Gate A that says something, whole: approving, rejecting or reopening. The event log holds them all; the
 * signed approval is read too, so the comment Gate A was approved with is shown whatever happened to the log.
 */
function gateAComments(f: Factory, ref: PlayRef, contract: Contract | null): GateAComment[] {
  const said: Omit<GateAComment, "testedBy">[] = [];
  const own = (comment: string) => {
    const { words, advice } = splitAdvice(comment);
    return { text: oneLine(words), ...(advice === null ? {} : { advice }) };
  };
  for (const e of readEvents(f, ref)) {
    const d = e.data as { gate?: unknown; decision?: unknown; comment?: unknown; asIs?: unknown };
    if (d.gate !== "A" || typeof d.comment !== "string" || !d.comment.trim()) continue;
    if (e.type === "gate.reopened") said.push({ decision: "reopened", at: e.ts, ...own(d.comment) });
    else if (d.decision === "approved" && onlyYes(d.comment)) continue;
    else if (e.type === "gate.decided") said.push({ decision: d.decision === "rejected" ? "rejected" : "approved", at: e.ts, ...own(d.comment), asIs: d.asIs === true || undefined });
  }
  const signed = loadApproval(f, ref, "A");
  if (signed?.decision === "approved" && signed.comment?.trim() && !onlyYes(signed.comment) && !said.some((x) => x.text === oneLine(signed.comment!))) said.push({ decision: "approved", at: signed.at, text: oneLine(signed.comment) });
  return said.map((x) => {
    const ids = rulingAnswers(x.text).answers.map((a) => a.id);
    return { ...x, testedBy: (contract?.assertions ?? []).filter((a) => a.answers?.some((id) => ids.includes(id))).map((a) => a.id) };
  });
}

export interface GateBReport {
  /** The snapshot verification.json says it tested, and the one snapshot.json says Gate B publishes. */
  verifiedSnapshotId: string | null;
  publishesSnapshotId: string | null;
  assertions: GateBAssertion[];
  /** What was confirmed by what, cost caps left out (confirmed.ts); null without a readable report. */
  confirmed: Confirmed | null;
  counts: { passed: number; stepTested: number; failed: number; unverified: number };
  realRecordsTested: number | null;
  /** The tested rows that came from a CSV file: nobody can show that such a file is a person's own list. */
  csvRows?: { rows: number; files: string[] };
  /** The ones of a person's own test-rows file, and the ones copied from an earlier run. */
  ownRows?: number;
  runRows?: number;
  /** An older gw counted these rows and didn't read who supplied them; `fix` has them checked. */
  uncheckedRows?: { fix: string };
  /** Tested rows that are a person's signal events (`gw test-data add --signal-event`): Clay lists them as manual, and Verify counts them as real. */
  signalEventRows?: string[];
  /** Tested rows that are events Greenware made (made-events.ts), in the engine's words: they never count as real records. */
  madeEvents?: { text: string; rowIds: string[] };
  /** Why those events hold no real record, or why there were none; `fix` is the command that makes them testable. */
  madeEventsNote?: { text: string; fix?: string };
  /** The command that has Build correct what keeps a test off a step, when Build can. */
  sendBack?: string;
  /** What to do about a step with a wrongly named field inside a function the play calls, which Build of this play can't change. */
  inFunction?: string;
  /** Workflows and functions: every step that may send or write, or that Greenware can't judge, with what its tests say of it (ORCHID-752). */
  draftSteps?: DraftSteps;
  /** audit.json, numbered as `gw accept --fix` names them (F1 first). */
  audit: { verdict: "pass" | "changes_requested"; findings: { id: string; area: string; severity: string; finding: string; fix?: string }[] } | null;
  /** A person's rulings about this snapshot (see currentRulings): accepted, sent to Build and not yet confirmed, and confirmed fixed by a later passing run. */
  accepted: { finding: string | null; text: string }[];
  /** Findings Verify or Audit raised again that a person's earlier ruling covers, so the play didn't stop on them. */
  underRuling: { finding: string; text: string; ruling: string }[];
  sentToBuild: { finding: string | null; text: string }[];
  fixed: { finding: string | null; text: string }[];
  /** Everything the person typed at Gate A, oldest first, with the assertions that test the answers in it. No assertion tests the rest of a comment. */
  gateAComments: GateAComment[];
  /** What was built, to read those comments against: the draft's steps by name, from the signed snapshot. Empty when it doesn't record them. */
  builtSteps: string[];
  /** Rulings made about earlier drafts, no longer shown as applying. */
  otherRulings: number;
  coverage: { requiresAcceptance: boolean; requiresFailedAcceptance: boolean; unverifiedIds: string[]; failedIds: string[]; waivedHoldoutIds: string[]; notChecked?: NotChecked; unverifiedHoldouts: Array<{ id: string; evidence: string }>; weak: Weak; total: number; excusedHoldoutIds: string[]; holdoutsDecision: string | null } | null;
  /** Where the agent's prose (verification.md, audit.md) or contract.json disagrees with the engine's records. */
  mismatches: string[];
  /** Records that are missing or unreadable. */
  problems: string[];
  /** Workflows: what goes live, from golive.md and the signed snapshot (Publish applies the edits after approval). */
  goLive?: GoLiveView;
  /** The planned-vs-built graph diff Build recorded in the signed snapshot (ORCHID-425). */
  planGraph?: { source: "table"; differences: string[]; /** Every step that differs, by name, in lines ready to be read out. */ readOut: string[] };
  /** Workflows: which client standards apply to this play (ORCHID-439). */
  standards?: { total: number; applied: string[]; requiresAck: boolean };
}

/** A file name an agent chose, so that it can't read as anything else: quoted, on one line, with no quotes or control characters of its own, and short. */
const fileNamed = (name: string): string => {
  const plain = [...oneLine(name).replace(/["'`\u2018-\u201f\u00ab\u00bb\u2039\u203a\uff02\uff07]/g, "")];
  return `"${plain.slice(0, MAX_FILE_NAME).join("").trim()}${plain.length > MAX_FILE_NAME ? "…" : ""}"`;
};
const MAX_FILE_NAME = 60;

const csvRowsLine = ({ rows, files }: { rows: number; files: string[] }): string =>
  `${rows} of the tested rows ${rows === 1 ? "is" : "are"} from ${files.length ? `${files.length === 1 ? "a CSV file" : `${files.length} CSV files`} that an agent named and uploaded (${files.slice(0, 3).map(fileNamed).join(", ")}${files.length > 3 ? `, and ${files.length - 3} more` : ""})` : "a CSV file that Greenware has no receipt for"}. Greenware can't show that it is a person's own list, so ${rows === 1 ? "it isn't counted as a real record: check that you know that row" : "they aren't counted as real records: check that you know those rows"}`;
const ownRowsLine = (rows: number): string => `${rows} of the real records ${rows === 1 ? "is a row" : "are rows"} of your own ${TEST_ROWS_DIR}/ CSV file, as you saved it`;
const runRowsLine = (rows: number): string => `${rows} of the tested rows ${rows === 1 ? "is a copy of an earlier run" : "are copies of earlier runs"}. Clay doesn't say what ${rows === 1 ? "that run was" : "those runs were"} started on, so ${rows === 1 ? "it" : "they"} may hold data somebody typed and ${rows === 1 ? "isn't counted as a real record" : "aren't counted as real records"}: check that you know ${rows === 1 ? "that row" : "those rows"}`;

const STATUS_WORDS = /\b(passed|step[-_ ]tested|failed|unverified)\b/gi;

/** verification.md, audit.md and contract.json against the validated JSON: any line the person might read that says something else. */
function findMismatches(dir: string, verification: Verification, audit: AuditRecord | null, contract: Contract | null, publishes: string | null): string[] {
  const out: string[] = [];
  const md = existsSync(join(dir, "verification.md")) ? readFileSync(join(dir, "verification.md"), "utf8") : "";
  for (const v of verification.verdicts) {
    for (const line of md.split("\n").filter((l) => new RegExp(`\\b${v.id}\\b`).test(l))) {
      const said = (line.match(STATUS_WORDS) ?? []).map((w) => w.toLowerCase().replace(/^step.tested$/, "step_tested"));
      // The engine records a step test Verify called a pass as step_tested, and Gate B says which it is.
      if (v.status === "step_tested" && said.includes("passed")) continue;
      if (said.length && !said.includes(v.status)) out.push(`verification.md says ${v.id} ${said[0]}, but verification.json (the engine's record) says ${v.status}`);
    }
    const recorded = contract?.assertions.find((a) => a.id === v.id)?.status;
    if (recorded && recorded !== "pending" && recorded !== "claimed" && recorded !== v.status) out.push(`contract.json has ${v.id} as ${recorded}, but verification.json says ${v.status}`);
  }
  if (audit && existsSync(join(dir, "audit.md"))) {
    const verdict = /^## Verdict[ \t]*$([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(readFileSync(join(dir, "audit.md"), "utf8"))?.[1] ?? "";
    const changes = /changes[_ ]requested/i.test(verdict);
    const pass = /\bpass(?:ed)?\b/i.test(verdict);
    if (audit.verdict === "changes_requested" && pass && !changes) out.push("audit.md's verdict reads as a pass, but audit.json (the engine's record) says changes_requested");
    if (audit.verdict === "pass" && changes) out.push("audit.md's verdict asks for changes, but audit.json (the engine's record) says pass");
  }
  if (publishes && verification.snapshotId !== publishes) out.push(`Verify tested snapshot ${verification.snapshotId}, but approving publishes snapshot ${publishes}`);
  return out;
}

export function gateBReport(f: Factory, ref: PlayState | PlayRef, steps?: DraftSteps): GateBReport {
  const dir = playDir(f, ref);
  const problems: string[] = [];
  const verification = readOptional(dir, "verification.json", (raw) => Verification.parse(raw));
  const contract = readOptional(dir, "contract.json", (raw) => Contract.parse(raw));
  const audit = readOptional(dir, "audit.json", (raw) => adviseOnCredits(AuditRecord.parse(raw)).audit);
  if (verification.problem) problems.push(verification.problem);
  if (contract.problem) problems.push(contract.problem);
  if (audit.problem && "deliverable" in ref && ref.deliverable === "workflow") problems.push(audit.problem);
  const { snap, problem: notOwn } = readSnapshot(f, ref);
  if (notOwn) problems.push(snapshotMismatch(f, ref, notOwn));
  const publishes = snap?.snapshotId ?? null;
  const play = "deliverable" in ref ? ref : null;
  const confirmed = confirmedChecks(f, ref);
  const by = new Map(Object.entries(confirmed?.by ?? {}).flatMap(([proof, ids]) => ids.map((id) => [id, proof as Proof] as const)));
  const assertions: GateBAssertion[] = (verification.value?.verdicts ?? []).map((v) => {
    const a = contract.value?.assertions.find((x) => x.id === v.id);
    return { id: v.id, statement: a?.statement ?? null, answers: a?.answers ?? [], kind: a?.kind ?? null, status: v.status, evidence: v.evidence, rowIds: v.rowIds, ...(by.has(v.id) ? { by: by.get(v.id)! } : {}), ...(v.assumptions?.length ? { assumptions: v.assumptions } : {}), ...(v.unread ? { unread: v.unread } : {}), ...(v.fix ? { fix: v.fix } : {}), needsHuman: v.needsHuman === true };
  });
  let coverage: GateBReport["coverage"] = null;
  if (verification.value && play && (play.deliverable === "workflow" || buildsFunction(play.deliverable))) {
    try {
      const c = gateBCoverage(f, ref);
      coverage = { requiresAcceptance: c.requiresAcceptance, requiresFailedAcceptance: c.requiresFailedAcceptance, unverifiedIds: c.unverifiedIds, failedIds: c.failedIds, waivedHoldoutIds: c.waivedHoldoutIds, ...(c.notChecked ? { notChecked: c.notChecked } : {}), unverifiedHoldouts: c.unverifiedHoldouts, weak: c.weak, total: c.total, excusedHoldoutIds: c.excusedHoldoutIds, holdoutsDecision: c.holdoutsDecision ? holdoutsDecisionLine(c.holdoutsDecision) : null };
    } catch {
      coverage = null;
    }
  }
  const rulings = play ? currentRulings(f, play) : { accepted: [], sent: [], fixed: [], other: 0 };
  const goLive = play?.deliverable === "workflow" ? goLiveView(f, play, snap, declaredWriteSwitches(dir)) : undefined;
  // The audience each trigger will run on, as the engine read it from Clay when the play reached Gate B (live-audience.ts).
  const recorded = goLive ? recordedAudiences(dir) : null;
  const audiences = recorded?.at === "gate_b" ? recorded : null;
  if (goLive && audiences) {
    goLive.triggers = goLive.triggers.map((t) => {
      const live = audiences.audiences.filter((a) => a.triggerId === t.id).map((a) => audienceLine(a, audiences.checkedAt));
      return live.length ? { ...t, live } : t;
    });
  }
  if (audiences?.error) problems.push(`could not read the trigger's audience from Clay when the play reached Gate B (${audiences.error})`);
  for (const name of suppressionListDrift(f, ref, snap?.suppressionHashes)) {
    problems.push(`suppression list "${name}" changed after Build (this draft still holds the earlier list): rebuild with ${rebuildCommand(f, ref, "human", `rebuild with updated ${name} suppression list`)}`);
  }
  const left = play?.deliverable === "workflow" ? leftSinceBuild(f, ref, snap?.repsHash) : null;
  if (left) problems.push(left);
  for (const why of snap ? uncheckedNow(f, ref.client, snap) : []) problems.push(`opt-out lists not checked: ${why}. Approving asks you about it at a terminal`);
  const supplied = play ? signalEventRowIds(f, play.client, `${play.client}/${play.id}`, f.config.clay) : new Set<string>();
  const signalEventRows = [...new Set((verification.value?.runs ?? []).map((x) => x.rowId))].filter((id) => supplied.has(id));
  const tested = [...new Set((verification.value?.runs ?? []).map((x) => x.rowId))];
  const made = snap && play?.deliverable === "workflow" ? madeEventRows(f, play) : new Map<string, unknown>();
  const madeRows = tested.filter((id) => made.has(id));
  const madeText = play && madeRows.length ? madeEventsText(f, play, madeRows) : null;
  const madeNote = snap && play?.deliverable === "workflow" ? madeEventsNote(f, play) : null;
  const madeWhy = play && madeNote ? loadMadeEvents(f, play) : null;
  const madeFix = play && madeNote && madeWhy?.source === "none" ? testableCommand(`${play.client}/${play.id}`, madeNote, madeWhy.say) : undefined;
  const auditValue = audit.value;
  if (auditValue?.verdict === "pass" && auditValue.findings.some((x) => x.severity === "blocker")) problems.push("audit.json says pass but lists a blocker: do not treat the audit as clean");
  const shownSteps = play && (play.deliverable === "workflow" || buildsFunction(play.deliverable)) ? steps ?? draftSteps(f, play) : undefined;
  // Read from the steps as they are now, so a play that reached Gate B under an older Greenware is told too.
  const field = wrongFields((shownSteps?.steps ?? []).map((s) => s.why ?? "").join("\n"));
  const fixes = play?.deliverable === "workflow" ? (["field", "gate"] as const).filter((x) => (x === "field" && field.own) || (play.untested?.snapshotId === verification.value?.snapshotId && play.untested?.fixes.includes(x))) : [];
  return {
    verifiedSnapshotId: verification.value?.snapshotId ?? null,
    publishesSnapshotId: publishes,
    assertions: assertions.map((a) => {
      // A failure counts as ruled on only in the words the person saw. One they sent back, and that passes now, is theirs whatever it says.
      const on = [...rulings.accepted, ...rulings.sent, ...rulings.fixed].filter((x) => x.stage === "verify");
      const ruled = a.status === "failed" ? on.some((x) => ruledOnFailure(x, a.id, a.fix ?? a.evidence)) : on.some((x) => x.finding === a.id);
      return ruled ? { ...a, ruled } : a;
    }),
    confirmed,
    counts: { passed: assertions.filter((x) => x.status === "passed").length, stepTested: assertions.filter((x) => x.status === "step_tested").length, failed: assertions.filter((x) => x.status === "failed").length, unverified: assertions.filter((x) => x.status === "unverified").length },
    realRecordsTested: verification.value?.realRecordsTested ?? null,
    ...(verification.value?.csvRows ? { csvRows: verification.value.csvRows } : {}),
    ...(verification.value?.ownRows ? { ownRows: verification.value.ownRows } : {}),
    ...(verification.value?.runRows ? { runRows: verification.value.runRows } : {}),
    ...(play && verification.value?.realRecordsTested && !verification.value.suppliersRead ? { uncheckedRows: { fix: `gw reject ${play.client}/${play.id} --gate B${play.deliverable === "workflow" ? " --to verify" : ""} --comment "Check who supplied the test rows"` } } : {}),
    ...(signalEventRows.length ? { signalEventRows } : {}),
    ...(madeText ? { madeEvents: { text: madeText, rowIds: madeRows } } : {}),
    ...(play && madeNote ? { madeEventsNote: { text: madeNote, ...(madeFix ? { fix: madeFix } : {}) } } : {}),
    ...(shownSteps ? { draftSteps: shownSteps } : {}),
    ...(play && fixes.length ? { sendBack: sendBackCommand(`${play.client}/${play.id}`, fixes) } : {}),
    // Build goes on to Verify by itself, so one that is sent there needs no second command.
    ...(play && field.functions.length ? { inFunction: `${correctFunctions(field.functions)}, then ${fixes.length ? "send the play to Build with the command above" : `have its steps tested: ${testAgain(`${play.client}/${play.id}`)}`}` } : {}),
    audit: auditValue ? { verdict: auditValue.verdict, findings: auditValue.findings.map((x, i) => ({ id: `F${i + 1}`, area: x.area, severity: x.severity, finding: x.finding, ...(x.fix ? { fix: x.fix } : {}) })) } : null,
    accepted: rulings.accepted.map(({ finding, text }) => ({ finding, text })),
    underRuling: play ? [...underRuling(f, play)].filter(([, x]) => !x.changed).map(([finding, x]) => ({ finding, text: x.text, ruling: `${x.ruling.id}: ${x.ruling.what} (${x.ruling.by})` })) : [],
    sentToBuild: rulings.sent.map(({ finding, text }) => ({ finding, text })),
    fixed: rulings.fixed.map(({ finding, text }) => ({ finding, text })),
    gateAComments: gateAComments(f, ref, contract.value),
    builtSteps: Object.entries(snap?.draftNodes ?? {}).filter(([id, n]) => id !== "(edges)" && n.name).map(([, n]) => n.name),
    otherRulings: rulings.other,
    coverage,
    mismatches: [
      ...(verification.value ? findMismatches(dir, verification.value, auditValue, contract.value, publishes) : []),
      ...(play?.deliverable === "workflow" ? goLiveClaims(dir, loadGoLive(dir)?.edits ?? []) : []),
      ...(audiences?.audiences.flatMap((a) => a.mismatches) ?? []),
    ],
    problems: goLive?.problem ? [...problems, goLive.problem] : problems,
    ...(goLive ? { goLive } : {}),
    ...(play?.deliverable === "workflow" ? { standards: gateBStandards(f, ref) } : {}),
    ...(snap?.planGraph && play?.deliverable === "workflow" ? { planGraph: { source: snap.planGraph.source, differences: snap.planGraph.differences, readOut: differencesReadOut(snap.planGraph.differences).map(visible) } } : {}),
  };
}

const MARK = { passed: "✓", step_tested: "◇", failed: "✗", unverified: "?" } as const;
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
const TONE = { passed: "good", step_tested: "warn", failed: "bad", unverified: "warn" } as const;

export function gateBLines(r: GateBReport): ReviewLine[] {
  const lines: ReviewLine[] = [...staysOffLines(r.draftSteps ?? {})];
  if (r.publishesSnapshotId) lines.push({ text: r.goLive?.edits.length ? `Approving publishes snapshot ${r.publishesSnapshotId} with golive.md's edits applied by Publish (draft sequences are never launched)` : `Approving publishes snapshot ${r.publishesSnapshotId} (draft sequences are never launched)` });
  if (r.standards) {
    lines.push(
      r.standards.applied.length
        ? { text: `Client standards: ${r.standards.applied.length} of ${r.standards.total} apply (${r.standards.applied.join(", ")})`, tone: "dim" }
        : { text: `Client standards: 0${r.standards.total ? ` of ${r.standards.total}` : ""} apply — no client standards apply — approve with --ack-no-standards`, tone: "warn" },
    );
  }
  if (r.goLive) goLiveLines(r.goLive).forEach((text, i) => lines.push({ text, tone: i === 0 ? "heading" : text.includes("Go-live edit [one-way]") ? "warn" : undefined }));
  for (const x of r.draftSteps ? draftStepLines(r.draftSteps) : []) lines.push({ text: x.text, ...(x.heading ? { tone: "heading" as const } : { tone: "warn" as const }) });
  if (r.sendBack && r.sendBack !== r.madeEventsNote?.fix) lines.push({ text: `To have Build correct this and the steps tested before you publish: ${r.sendBack}`, tone: "dim" });
  if (r.inFunction) lines.push({ text: r.inFunction, tone: "dim" });
  for (const m of r.mismatches) lines.push({ text: `! ${m}`, tone: "bad" });
  for (const p of r.problems) lines.push({ text: `! ${p}`, tone: "bad" });
  if (r.assertions.length) {
    lines.push({ text: `Verification (verification.json): ${r.confirmed ? confirmedCounts(r.confirmed) : `${r.counts.passed} passed, ${r.counts.failed} failed, ${r.counts.unverified} not confirmed`}${r.realRecordsTested !== null ? ` · ${r.realRecordsTested} real record${r.realRecordsTested === 1 ? "" : "s"} tested` : ""}`, tone: "heading" });
    if (r.uncheckedRows) lines.push({ text: `  An older Greenware counted these real records by Clay's label alone. Nothing checked whether an agent typed or uploaded them. To have them checked before you publish (an older play may run Build again first): ${r.uncheckedRows.fix}`, tone: "warn" });
    if (r.csvRows) lines.push({ text: `  ${csvRowsLine(r.csvRows)}`, tone: "warn" });
    if (r.runRows) lines.push({ text: `  ${runRowsLine(r.runRows)}`, tone: "warn" });
    if (r.ownRows) lines.push({ text: `  ${ownRowsLine(r.ownRows)}` });
    if (r.signalEventRows) lines.push({ text: `  ${r.signalEventRows.length} tested row${r.signalEventRows.length === 1 ? " is a signal event" : "s are signal events"} a person added (Clay lists them as manual): ${r.signalEventRows.join(", ")}`, tone: "warn" });
    if (r.madeEvents) lines.push({ text: `  ${r.madeEvents.text}. They show what the workflow does with such an event; nobody observed one. They aren't counted as real records.` });
    if (r.madeEventsNote) lines.push({ text: `  ${r.madeEventsNote.text}`, tone: r.madeEventsNote.fix ? "warn" : undefined });
    if (r.madeEventsNote?.fix) lines.push({ text: `  To have it tested before you publish: ${r.madeEventsNote.fix}`, tone: "dim" });
    if (r.coverage?.holdoutsDecision) lines.push({ text: `  ${r.coverage.holdoutsDecision} (holdout ${r.coverage.excusedHoldoutIds.join(", ")} not passed)`, tone: "warn" });
    if (r.coverage?.notChecked) lines.push({ text: `  ${notCheckedLine(r.coverage.notChecked)}`, tone: "warn" });
    if (r.coverage?.requiresFailedAcceptance) lines.push({ text: `  ${r.coverage.failedIds.length}/${r.coverage.total} assertions FAILED (${r.coverage.failedIds.join(", ")}): publishing needs${readyFlag("--accept-failed", r.coverage.failedIds)}`, tone: "bad" });
    if (r.coverage?.requiresAcceptance) {
      lines.push({ text: `  ${cut(acceptanceWhy(r.coverage).join("; "), 1200)}: publishing needs${readyFlag("--accept-unverified", acceptanceIds(r.coverage))}`, tone: "warn" });
    }
    for (const a of r.assertions) {
      const disposition = a.ruled ? " (ruled on by a person)" : r.underRuling.some((x) => x.finding === a.id) ? " (under your earlier ruling, below)" : "";
      const yours = a.answers.length ? ` (tests your answer${a.answers.length === 1 ? "" : "s"} ${a.answers.join(", ")})` : "";
      const on = a.by === "records" && a.rowIds.some((id) => r.madeEvents?.rowIds.includes(id)) ? " (some of its rows are events Greenware made)" : (a.by && BY[a.by]) || "";
      lines.push({ text: `  ${MARK[a.status]} ${a.id}${a.kind ? ` [${a.kind}]` : ""}${a.statement ? ` ${cut(a.statement, 100)}` : ""}: ${a.status.toUpperCase().replace("_", "-")}${on}${yours}${disposition}`, tone: a.by === "assumed" ? "warn" : TONE[a.status] });
      lines.push({ text: `      ${cut(a.evidence)}${a.rowIds.length ? ` [rows: ${a.rowIds.join(", ")}]` : ""}`, tone: "dim" });
      if (a.by === "unread") lines.push({ text: `      ${cut(a.unread ?? "An older Greenware didn't keep what this check rests on", 300)}. To have it checked again before you publish, reject Gate B with --to verify (an older play may run Build again first)`, tone: "warn" });
      for (const x of a.assumptions ?? []) lines.push({ text: `      simulated Clay assumed: ${cut(x, 300)}`, tone: "warn" });
      if (a.status === "failed" && a.fix) lines.push({ text: `      fix: ${cut(a.fix)}`, tone: "dim" });
    }
  }
  if (r.gateAComments.length) {
    lines.push({ text: "What you said at Gate A, word for word (check the draft does it):", tone: "heading" });
    for (const c of r.gateAComments) {
      lines.push({ text: `  ${c.decision}${c.asIs ? " as is" : ""} ${c.at.slice(0, 10)}: "${c.text}"${c.advice ? ` · ${ADVISED}: "${c.advice}"` : ""}` });
      lines.push(c.testedBy.length ? { text: `     ${c.testedBy.join(", ")} test${c.testedBy.length === 1 ? "s" : ""} your answers in it; no assertion tests anything else in it`, tone: "dim" } : { text: "     no assertion tests it", tone: "warn" });
    }
    if (r.builtSteps.length) lines.push({ text: `  What was built, to compare: ${r.builtSteps.join(" · ")}` });
  }
  if (r.audit) {
    lines.push({ text: `Audit (audit.json): ${r.audit.verdict === "pass" ? "pass" : "changes requested"}${r.audit.findings.length ? `, ${r.audit.findings.length} finding${r.audit.findings.length === 1 ? "" : "s"}` : ""}`, tone: "heading" });
    for (const x of r.audit.findings) lines.push({ text: `  ${x.severity === "blocker" ? "✗" : x.severity === "needs_human" ? "?" : "·"} ${x.id} ${x.severity} [${x.area}] ${cut(x.finding)}${x.fix ? ` → ${cut(x.fix, 100)}` : ""}`, tone: x.severity === "blocker" ? "bad" : x.severity === "needs_human" ? "warn" : "dim" });
  }
  for (const x of r.accepted) lines.push({ text: `accepted by a person: ${x.text}`, tone: "warn" });
  for (const x of r.underRuling) lines.push({ text: `${x.finding} didn't stop the play: ${cut(x.text)}`, tone: "warn" }, { text: `    under your earlier ruling ${cut(x.ruling, 400)}`, tone: "warn" });
  for (const x of r.sentToBuild) lines.push({ text: `sent to Build on a person's ruling, not confirmed fixed by a later passing run: ${x.text}`, tone: "warn" });
  for (const x of r.fixed) lines.push({ text: `fixed on a person's ruling, confirmed by a later passing run: ${x.text}`, tone: "good" });
  if (r.otherRulings) lines.push({ text: `${r.otherRulings} earlier ruling${r.otherRulings === 1 ? "" : "s"} on other drafts of this play are not carried to this snapshot`, tone: "dim" });
  if (r.planGraph) {
    const n = r.planGraph.differences.length;
    lines.push({
      text: n ? `Plan vs built graph (plan.md's node table): ${n} recorded difference${n === 1 ? "" : "s"} Build made on purpose` : "Plan vs built graph (plan.md's node table): the draft builds the approved graph",
      tone: "heading",
    });
    for (const d of r.planGraph.differences.slice(0, shorten ? 6 : n)) lines.push({ text: `  Δ ${cut(d, 140)}`, tone: "warn" });
    if (n > 6) lines.push({ text: `  … and ${n - 6} more recorded difference${n - 6 === 1 ? "" : "s"} (snapshot.json planGraph)`, tone: "dim" });
  }
  return plainLines(lines);
}
