import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { readable, readFile } from "./fsutil.ts";
import { type Confirmed, confirmedChecks, type Proof, type Weak } from "./confirmed.ts";
import { adviseOnCredits } from "./credits.ts";
import { clientDir, type Factory, loadClient } from "./factory.ts";
import { chosenForLater, gateArtifacts, gateBCoverage, gateBStandards, loadApproval, type NotChecked } from "./gates.ts";
import { holdoutsDecisionLine } from "./decisions.ts";
import { specLists, uncheckedNow } from "./held-lists.ts";
import { buildsFunction, pipelineFor } from "./pipeline.ts";
import { quoted } from "./printable.ts";
import { listPlays, type PlayRef, playDir, readEvents, refString } from "./play.ts";
import { ADVISED, splitAdvice } from "./advice.ts";
import { saysNoPastResults } from "./no-data.ts";
import { differencesReadOut, planRows } from "./plan-graph.ts";
import { isGateYes, linesOf, oneLine, quoteArg, rulingAnswers, visible } from "./reasons.ts";
import { sha256 } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { type AudienceMap, AuditRecord, Contract, type KeptDraft, type PlayState, Verification } from "./schemas.ts";
import { MAP_SAYS } from "./shown.ts";
import { cutId, type Debt, howMany, notApplied, records, titleOf } from "./audience-exclusions.ts";
import { exclusionOf, filterKey } from "./audience-roles.ts";
import { audienceMapNotes, audienceMapWarnings, awaySays, groupsChanged, hasMap, loadAudienceMap, mapElsewhere, mapLost, readAt, unanswered, unansweredSays } from "./audience-map.ts";
import { neverKey, optOutUnchecked, standing, todayOnlySays, usesRefused } from "./audience-opt-outs.ts";
import { planUnusedSuppressions, recordsLine } from "./opt-out-records.ts";
import { loadQuestions } from "./questions.ts";
import { idleListLines } from "./saved-lists.ts";
import { meaningLines } from "./field-meaning-checks.ts";
import { humanAnswered } from "./requirements.ts";
import { keptLine, leftoverSignals, recreateCommand, settleSignal, signalCommand, signalNow } from "./engine-signals.ts";
import { loadPrereqs, personTodos, reopenedTodos } from "./setup.ts";
import { SIGNAL_EVENT_TRIGGER, signalEventCommand } from "../clay/triggers.ts";
import { readLedger, signalEventRowIds } from "./ledger.ts";
import { standardApplies, standardsIn } from "./standards.ts";
import { needsSignalEvents } from "./verify-evidence.ts";
import { currentRulings, ruledOnFailure } from "./rulings.ts";
import { underRuling } from "./blocked-build.ts";
import { type DraftSteps, draftSteps } from "./gate-steps.ts";
import { wrongFields } from "./draft-reach.ts";
import { correctFunctions, sendBackCommand, testAgain } from "./untested.ts";
import { madeEventRows, madeEventsNote, madeEventsText, testableCommand } from "./made-events.ts";
import { loadMadeEvents } from "./made-guard.ts";
import { personRowUses, TEST_ROWS_DIR } from "./test-rows.ts";
import { rebuildCommand } from "./freeze.ts";
import { readSnapshot, shownSnapshot, snapshotMismatch } from "./snapshot.ts";
import { openDeclarations } from "./declarations.ts";
import { isAddress } from "./lookup-address.ts";
import { readOnlyCommand, WRONG_DECLARATION } from "./read-only-functions.ts";
import { declaredWriteSwitches, lateUses } from "./standard-constraints.ts";
import { goLiveClaims, type GoLiveView, goLiveView, loadGoLive } from "./golive.ts";
import { audienceLines, namesNobody } from "./filter-words.ts";
import { recipeReviewEntries, rowAudienceIds } from "./audience-recipes.ts";
import { audienceLine, recordedAudiences } from "./live-audience.ts";
import { planQueryNotes, salesforceReads } from "./plan-queries.ts";
import { inClientsWorkspace } from "../clay/twin-world/index.ts";
import { ANSWERS_NOT_TESTED, audienceTable, PLAN_DEVIATIONS, planDescribesData, section } from "./validate.ts";
import { planLeavesOut, publishedApplies, publishedHidden, savedNow } from "./leaves-out.ts";
import { readWorkspaceFacts } from "./workspace.ts";
import { keptRepsLine, leftSinceBuild, repsChangedLine } from "./play-reps.ts";
import { listTestText, nobodyCleared } from "./list-tests.ts";
import { listProblem, suppressionListDrift, suppressionLists } from "./suppression.ts";

/**
 * What a person is approving at a gate, built from the engine's own records (the signed snapshot, the
 * validated verification.json, contract.json and audit.json, prereqs.json) and never from agent prose.
 * Every surface (gw show, the Herdr popup and viewer, the board) renders these lines; none re-derives them.
 */

/** A line about the client's audience map. `own`: what of it a yes at this gate is to, when that isn't all of it; null for none. */
export interface MapLine extends ReviewLine {
  own?: string | null;
}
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
export function plainLine(text: string): string {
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

export const plainLines = (lines: ReviewLine[]): ReviewLine[] => lines.map((l) => ({ ...l, text: `${visible(l.text.slice(0, l.lead ?? 0))}${plainLine(l.text.slice(l.lead ?? 0))}` }));

/** The longest to-do Gate A shows whole. A condition at its end is what the person has to see, so a longer one says where the rest is. */
const MAX_TODO = 1000;
/** Shows a play's to-do texts on one line each. */
export const todoText = (f: Factory, play: PlayRef) => (text: string): string => {
  const t = oneLine(text);
  return t.length <= MAX_TODO ? t : `${t.slice(0, MAX_TODO).trimEnd()}… (${t.length - MAX_TODO} more characters: read all of it before you approve, in ${relative(f.root, join(playDir(f, play), "prereqs.json"))} under "external")`;
};

export function cut(text: string, max = MAX_EVIDENCE): string {
  const t = oneLine(text);
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function readOptional<T>(dir: string, file: string, parse: (raw: unknown) => T): { value: T | null; problem: string | null } {
  const p = join(dir, file);
  if (!existsSync(p)) return { value: null, problem: `${file} is missing` };
  try {
    return { value: parse(JSON.parse(readFile(p))), problem: null };
  } catch (e) {
    return { value: null, problem: `${file} is unreadable: ${cut((e as Error).message, 120)}` };
  }
}

/** The files the person should read before deciding, in the play folder, exactly those the gate's approval is bound to plus the rulings. */
export function gateReviewFiles(f: Factory, play: PlayState, gate: "A" | "B"): string[] {
  const dir = playDir(f, play);
  const bound = gateArtifacts(play.deliverable, gate, !!play.workbook).map((x) => x.replace(/\?$/, ""));
  const extra = play.deliverable !== "workflow" ? (gate === "A" ? ["needs-ruling.md"] : []) : gate === "A" ? ["requirements.json", "needs-ruling.md"] : ["audit.json", "workflow.built.mmd", "golive.md"];
  return [...new Set([...bound, ...extra])].filter((x) => existsSync(join(dir, x)));
}

/** What approving Gate A creates in the client's Clay workspace, and what the plan leaves to the person, by subject. */
export interface GateACreates {
  /** prereqs.json is missing or can't be read. */
  problem: ReviewLine[];
  /** Fields, audiences and records. */
  creates: ReviewLine[];
  /** Whom each audience names. */
  names: ReviewLine[];
  signals: ReviewLine[];
  /** Signals of an earlier plan that are still in Clay. */
  leftover: ReviewLine[];
  reopened: ReviewLine[];
  done: ReviewLine[];
  /** A person's word that something only reads, which Clay has since contradicted. */
  ended: ReviewLine[];
  /** To-dos the plan put too early, and all that are due later. */
  moved: ReviewLine[];
  later: ReviewLine[];
  rows: ReviewLine[];
  declarations: ReviewLine[];
}

/** Gate A: what approving creates in the client's Clay workspace, from prereqs.json. */
export function gateACreates(f: Factory, play: PlayState): GateACreates {
  const out: GateACreates = { problem: [], creates: [], names: [], signals: [], leftover: [], reopened: [], done: [], moved: [], later: [], rows: [], ended: [], declarations: [] };
  if (play.deliverable !== "workflow") return out;
  let prereqs: ReturnType<typeof loadPrereqs>;
  try {
    prereqs = loadPrereqs(playDir(f, play));
  } catch (e) {
    out.problem.push({ text: `prereqs.json is unreadable: ${cut((e as Error).message, 160)}`, tone: "bad" });
    return out;
  }
  if (!prereqs) {
    out.problem.push({ text: "prereqs.json is missing: Gate A cannot create anything until Plan writes it", tone: "bad" });
    return out;
  }
  const names = (xs: { name: string }[]) => xs.map((x) => x.name).join(", ");
  out.creates.push({ text: "Approving Gate A creates, in the client's Clay workspace (prereqs.json):", tone: "heading" });
  out.creates.push({ text: `  ${prereqs.fields.length} field${prereqs.fields.length === 1 ? "" : "s"}${prereqs.fields.length ? `: ${names(prereqs.fields)}` : ""}` });
  out.creates.push({ text: `  ${prereqs.audiences.length} saved audience${prereqs.audiences.length === 1 ? "" : "s"}${prereqs.audiences.length ? `: ${prereqs.audiences.map((a) => `${a.name}${a.role ? ` (${a.role})` : ""}${a.id ? ` [existing ${a.id}: not created; changed only with --update-audience]` : ""}`).join(", ")}` : ""}` });
  out.names.push(...audienceReview(f, play, prereqs));
  if (prereqs.records.length) out.creates.push({ text: `  reads ${prereqs.records.length} named record${prereqs.records.length === 1 ? "" : "s"}: ${prereqs.records.map((r) => `${r.key}=${r.recordId}`).join(", ")}` });
  // What needs the person's yes (tables, duplicate fields, to-dos Build needs) is the list's (gate-asks.ts). Later to-dos
  // are listed here, so nothing a person owes comes as a surprise.
  const whole = todoText(f, play);
  const todos = personTodos(f, play);
  // Signals the engine creates once Gate A is approved: approving is what authorizes the exact create shown, paused.
  if (prereqs.signals.length) {
    const ref = `${play.client}/${play.id}`;
    const states = new Map(prereqs.signals.map((s) => [s.key, signalNow(f, play, s)]));
    const creates = [...states.values()].filter((x) => x.state === "none").length;
    out.signals.push({ text: creates ? `Approving also has the engine create ${prereqs.signals.length === 1 ? "this signal" : creates === prereqs.signals.length ? "these signals" : "the ones here that don't exist yet,"} paused, once, before Build (prereqs.json signals):` : "The signals this plan listens to (prereqs.json signals):", tone: "heading" });
    for (const s of prereqs.signals) {
      const now = states.get(s.key)!;
      const done = now.state === "same";
      const watched = ((s.input.segmentIds as unknown[]) ?? []).map((id) => String(id).replace(/^audience:/, "")).join(", ");
      out.signals.push({ text: `  ${s.key}: ${s.type} "${s.name}" watching ${watched}${s.schedule ? `, ${s.schedule}` : ""}${done ? " (already created)" : now.state === "kept" ? " (not created: you kept another signal for it)" : now.state === "changed" ? " (CHANGED since its signal was made)" : ""}`, tone: done ? "dim" : "warn" });
      // Whole, never cut: this is exactly what approving authorizes (prereqs.json is hashed into the approval).
      if (now.state === "none") out.signals.push({ text: `    ${signalCommand(s)}`, tone: "dim" });
      if (now.state === "unconfirmed") out.signals.push({ text: `    An earlier create of it may have reached Clay and was never confirmed, so approving doesn't send it again. Look in gw clay signals list; if it's there: gw todo done ${ref} ${s.key} --value "<its sig_ id>"`, tone: "warn" });
      if (now.state === "kept") out.signals.push({ text: `    The workflow listens to the one you kept, not to the one above. ${keptLine(f, play, s.key, now)}`, tone: "warn" });
      if (now.state !== "changed" && now.state !== "unknown") continue;
      if (!now.id && !now.trigger) {
        out.signals.push({ text: `    It is recorded done without a signal id, so gw can't tell whether you have one in Clay. If you don't, this clears that record, and approving creates it paused: ${recreateCommand(play, s.key)}`, tone: "warn" });
        out.signals.push({ text: `    If you do, name it for this plan: ${settleSignal(play, s.key, now).keep}`, tone: "warn" });
        continue;
      }
      const { keep, replace } = settleSignal(play, s.key, now);
      out.signals.push({ text: `    was: ${now.was ? signalCommand(now.was) : "nothing on file says which config its signal was made with"}`, tone: "warn" });
      out.signals.push({ text: `    now: ${signalCommand(s)}`, tone: "warn" });
      out.signals.push({ text: `    The old signal${now.id || now.trigger ? ` (${[now.id, now.trigger].filter(Boolean).join(", trigger ")})` : ""} is still in Clay, unchanged: gw never updates or deletes one. Approving is refused until you settle it, so nothing is made twice:`, tone: "warn" });
      out.signals.push({ text: `      keep the old one for this plan: ${keep}`, tone: "warn" });
      out.signals.push({ text: `      or delete it, and approving creates the new one paused: ${replace}`, tone: "warn" });
    }
    out.signals.push({ text: `  Its price is unknown until it's created: read it in Clay, then decide whether to resume it. Resuming spends and is yours alone (gw action ${ref} --confirm -- signals resume <its td_ id>); nothing resumes, updates or deletes it for you.`, tone: "dim" });
    out.signals.push({ text: "  If Clay holds the create for approval, that is one more Clay prompt (aar_…) to approve in Clay.", tone: "dim" });
  }
  for (const x of leftoverSignals(f, play, prereqs.signals)) {
    const label = [x.id, x.trigger].filter(Boolean).join(", trigger ");
    const drop = `gw action ${play.client}/${play.id} --confirm -- signals delete ${x.trigger ?? '"<its td_ id, from gw clay signals list>"'}`;
    out.leftover.push({ text: `  ${x.beside ? `Another signal for ${x.key} (${label}) was made or recorded for this play, and the workflow doesn't listen to it.` : `An earlier plan's signal for ${x.key} (${label}) is not in this plan.`} If you haven't deleted it, it is still in Clay and stays as it is: ${drop}`, tone: "warn" });
  }
  const reopened = reopenedTodos(f, play);
  if (reopened.length) {
    out.reopened.push({ text: `You recorded ${reopened.length === 1 ? "this" : "these"} for an earlier plan, and what ${reopened.length === 1 ? "it asks" : "they ask"} has changed, so ${reopened.length === 1 ? "it is" : "they are"} open again:`, tone: "heading" });
    for (const x of reopened) {
      out.reopened.push({ text: `  ${x.key}: ${whole(x.what)}. Since then: ${whole(x.why)}`, tone: "warn" });
      out.reopened.push({ text: `    if what you recorded still holds: gw todo done ${play.client}/${play.id} ${x.key}${x.value === null ? "" : ` --value ${quoteArg(x.value)}`}`, tone: "dim" });
    }
  }
  for (const x of todos.filter((x) => x.done && (x.neededBy === "build" || x.readAsLaunch) && !x.engine)) out.done.push({ text: `  done: ${x.key}: ${whole(x.what)}${x.savedLists ? ` (lists saved: ${x.savedLists.join(", ")})` : ""}`, tone: "dim" });
  const moved = todos.filter((x) => x.readAsLaunch && !x.done);
  if (moved.length) out.moved.push({ text: `This plan put ${moved.length} to-do${moved.length === 1 ? "" : "s"} before Gate A or Build. Greenware reads ${moved.length === 1 ? "it" : "them"} as due before go-live: Build goes on without ${moved.length === 1 ? "it" : "them"}, and Gate B waits for ${moved.length === 1 ? "it" : "them"}.`, tone: "heading" });
  const later = todos.filter((x) => x.neededBy !== "build" && !x.engine && !(x.readAsLaunch && x.done));
  for (const x of later) out.later.push({ text: `  later, for a person (${x.neededBy === "after_launch" ? "after go-live" : `needed by ${x.neededBy}`}): ${x.key}: ${whole(x.what)}${x.setting ? ` [setting ${x.setting.name}${x.required ? "" : ", optional"}; find it in ${whole(x.setting.where)}${x.done ? "; supplied" : ""}]` : ""}`, tone: "dim" });
  for (const x of personRowUses(playDir(f, play))) out.rows.push({ text: `  ${x.text}`, tone: x.warn ? "warn" : "dim" });
  // A suggestion, never a stop: undeclared, it counts as a write, and what needs a test through it reaches Gate B unproven.
  const open = openDeclarations(f, play);
  if (open.length) {
    const one = open.length === 1;
    out.declarations.push({ text: `If ${one ? "this only reads" : "one of these only reads"}, say so. Greenware can't see everything ${one ? "it does" : "they do"}, so it counts ${one ? "it as a write and won't run a test through it" : "them as writes and won't run a test through them"}. Nothing waits for this. Say it only of one that changes nothing and sends nothing: ${WRONG_DECLARATION}.`, tone: "heading" });
    for (const x of open) {
      if (x.ended) out.ended.push({ text: `  ${x.name === x.id ? "" : `${x.name}: `}${x.ended}.`, tone: "warn" });
      // Until Clay was asked, it isn't known whether one play is all it can hold for.
      const every = x.shown?.whole === true;
      out.declarations.push(
        { text: `  ${x.name === x.id ? "" : `${x.name}: `}you'd vouch that ${x.shown?.vouch ?? "nothing in it sends or changes anything, as it is set up now"}. It holds ${isAddress(x.id) ? `for every play of ${play.client}, for this address only` : every ? `for every play of ${play.client}, until it changes in Clay` : "for this play, until Clay shows a change"}:` },
        { text: `  ${readOnlyCommand(play.client, x.id, every ? undefined : play.id)}`, tone: "warn" as const },
      );
    }
  }
  return out;
}

/**
 * Gate A: a signal trigger's test dataset has no source of its own (GitHub #196), so say where its rows come from and
 * how a person adds their own.
 */
export function signalEventLines(f: Factory, play: PlayState): ReviewLine[] {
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
export function answerLines(f: Factory, play: PlayState): { heading: string; answers: ReviewLine[][] } | null {
  let answers;
  try {
    answers = (loadQuestions(f, play)?.questions ?? []).filter(humanAnswered);
  } catch {
    return null;
  }
  if (!answers.length) return null;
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
  const each = answers.map((q) => {
    const lines: ReviewLine[] = [];
    const cites = assumptions.filter((l) => new RegExp(`\\b${q.id}\\b`).test(l)).map((l) => l.trim().replace(/^[-*]\s*/, ""));
    const said = q.answer!.trim();
    lines.push({ text: `  ${q.id} you: ${oneLine(said)}` });
    if (!cites.length) lines.push({ text: "     spec.md: doesn't cite it", tone: "bad" });
    for (const c of cites) {
      const repeats = words(c).includes(words(said));
      lines.push({ text: `     spec.md: ${oneLine(c)}${repeats ? "" : "  (doesn't repeat your answer: check it applies it)"}`, tone: repeats ? "dim" : "warn" });
    }
    if (plan) lines.push(...planAnswerLines(plan, q.id));
    if (contract) lines.push(...contractAnswerLines(contract, untested, q.id));
    return lines;
  });
  return { heading: plan ? "Your answers, and how spec.md and plan.md say they apply them:" : "Your answers, and how spec.md says it applies them:", answers: each };
}

/**
 * The contract.json assertions that test one answer (ORCHID-241), or the spec's reason it isn't tested. Verify
 * gives every assertion a verdict, so an answer cited here is tested before Gate B; an untested one is the person's
 * to accept now.
 */
function contractAnswerLines(contract: Contract, untested: string[], id: string): ReviewLine[] {
  const bound = contract.assertions.filter((a) => a.answers?.includes(id));
  if (bound.length) return bound.map((a): ReviewLine => ({ text: `     contract: ${a.id} [${a.kind}] ${oneLine(a.statement)}`, tone: "dim" }));
  const reason = untested.find((l) => new RegExp(`\\b${id}\\b`).test(l));
  if (reason) return [{ text: `     contract: not tested: ${oneLine(reason.trim().replace(/^[-*]\s*/, ""))}  (Verify won't check this answer: accept that, or reject to have it tested)`, tone: "warn" }];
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
    ? { text: `     plan.md deviates: ${oneLine(text)}  (the plan doesn't follow your answer: your ruling decides)`, tone: "bad" }
    : { text: `     plan.md: ${oneLine(text)}`, tone: "dim" }));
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
  const say = (who: string, role: string | undefined, filter: unknown): ReviewLine[] => (namesNobody(filter) ? [] : audienceLines(`${who}${role ? ` (${role})` : ""}`, role, filter, (id) => names.get(id)).map((text) => ({ text: `    ${text}`, ...(text.includes(": gw can't ") ? { tone: "warn" as const } : {}) })));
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

/** Which opt-out field or list the play reads (ORCHID-792), at both gates of a play that may draft, send or enroll. */
export function optOutRecordLines(f: Factory, play: PlayState, gate: "A" | "B"): ReviewLine[] {
  const line = recordsLine(f, play, gate);
  return line ? [{ text: line.text, ...(line.warn ? { tone: "warn" as const } : {}) }] : [];
}

/**
 * What could leave people out and nothing uses: an audience the plan lists and gives no step (ORCHID-792), and at Gate A
 * the saved lists a plan passes over because it says nothing leaves Clay (ORCHID-803).
 */
export function unusedSuppressionLines(f: Factory, play: PlayState, gate: "A" | "B"): ReviewLine[] {
  if (play.deliverable !== "workflow") return [];
  const idle = gate === "A" ? idleListLines(f, play) : [];
  const dir = playDir(f, play);
  const plan = join(dir, "plan.md");
  if (!existsSync(plan)) return idle;
  if (gate === "B" || !planDescribesData(dir)) {
    const audiences = gate === "B" ? (shownSnapshot(f, play)?.unusedSuppressions ?? []).map((name) => ({ name, steps: [] })) : planUnusedSuppressions(f, play, readFileSync(plan, "utf8"));
    const where = gate === "B" ? "nothing that goes live uses it" : "no step of the plan is given it";
    return [...idle, ...audiences.map(({ name, steps }): ReviewLine => ({ tone: "warn", text: steps.length
      ? `The plan names ${name} in step${steps.length > 1 ? "s" : ""} ${steps.length > 1 ? `${steps.slice(0, -1).join(", ")} and ${steps.at(-1)}` : steps[0]}, and Greenware can't tell whether ${steps.length > 1 ? "those steps leave" : "that step leaves"} those people out.`
      : `The plan lists ${name} as a suppression, and ${where}. Unless something else leaves the same people out, they can still be contacted.` }))];
  }
  return idle;
}

/**
 * Which opt-out lists a play applies: by its spec at Gate A, and by what its steps hold and do at Gate B. Always said of a
 * function or routine; of a workflow, whose plan has them, at Gate B when it holds any. "Applies" is for a draft with no
 * path that lets anybody through whom the list didn't clear, and that contacts nobody at an address it didn't look up
 * (list-use.ts); each names the field that was looked up. Anything else "checks" it, with the step to
 * look at. Then what the test rows showed, with the ones it couldn't check apart: those are stopped too.
 */
export function optOutListLines(f: Factory, play: PlayState, gate: "A" | "B"): ReviewLine[] {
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
    if (listProblem(f, play.client, x)) return [[x, { why: "The files of the saved list can't be used, so nobody can tell whether this is the list you saved" }]];
    const kept = recorded ? snap!.onlyCheckedLists?.[x] : undefined;
    if (kept) return [[x, { ...kept, why: [kept.why, ...still(kept)].join("; ") }]];
    if (applies(x)) return [];
    if (!recorded && spec.callers.includes(x)) return [[x, { why: "The caller must stop everyone it isn't `clear` for: the function itself won't stop anyone", caller: true }]];
    // Built by an earlier gw: its spec or plan names the list, and nothing says what its steps do with it.
    return gate === "B" ? [[x, { why: `An earlier gw built it. Its list step lets people on when it has no email or domain to look up, and no record says what the later steps do. To build it so that it stops them: ${rebuildCommand(f, play, "human", "rebuild it with the current opt-out list step")}` }]] : [];
  }));
  const applied = lists.filter((x) => !loose.has(x));
  const others = saved.filter((x) => !lists.includes(x));
  const note = lists.length ? (others.length && fn ? ` (saved, and not applied here: ${others.join(", ")})` : "") : ` (${saved.length ? `saved, and not applied here: ${saved.join(", ")}` : "none saved"})`;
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
export function queryLines(f: Factory, play: PlayState): { answered: ReviewLine[]; rest: ReviewLine[] } {
  if (play.deliverable !== "workflow") return { answered: [], rest: [] };
  const reads = salesforceReads(readLedger(f, play.client).calls, refString(play), f.config.clay);
  const { answered, ...rest } = inClientsWorkspace(f, play.client, () => planQueryNotes(playDir(f, play), f.config.clay, reads));
  const lines = (texts: string[]) => texts.map((text) => ({ text, tone: "warn" as const }));
  return { answered: lines(answered ? [answered] : []), rest: lines(Object.values(rest)) };
}

/** Whom the plan leaves out, by the map and the plan as they are now. Null before there is a plan. */
const plannedOut = (f: Factory, play: PlayState, map: AudienceMap) => (existsSync(join(playDir(f, play), "plan.md")) ? planLeavesOut(f, play, savedNow(f, play.client, map)) : null);
/** Which lists or filters a plan misses: another one that holds as many is another answer. It can name people, so it is only ever hashed. */
const missingOf = (d: Debt): string => canonical(d.missing.map(({ cut }) => [cutId(cut), cut.filter === undefined ? null : filterKey(cut.filter)].join(" ")).sort());
/** Each exclusion the client's map knows and this plan doesn't apply, with how many that is. `own`: what a yes to it is to. */
function notLeftOut(f: Factory, play: PlayState, map: AudienceMap, gate: "A" | "B"): Array<{ text: string; own?: string }> {
  const applied = plannedOut(f, play, map);
  if (!applied) return [];
  const again = (d: { key: string }) => `gw reject ${play.client}/${play.id} --gate ${gate} --to plan --comment "leave out ${d.key}"`;
  const debts = notApplied(map, applied);
  const refused = usesRefused(map, applied);
  return [
    ...(refused ? [{ text: `Clay refuses a filter this plan leaves people out by, so it leaves nobody out by it. To plan it again without: ${again({ key: refused.length ? refused.join(" and ") : "nobody by the filter Clay refuses" })}` }] : []),
    ...debts.map((d) => {
      const text = d.why ? `this play may reach ${howMany(d)} in ${titleOf(d.entry)}; the plan says why: ${d.why}`
      : d.today ? `this plan leaves out only the values ${d.today.join(" and ")} has today, so whoever gets one added later is contacted. To leave them out too: ${again(d.entry)}`
      : `this plan doesn't leave out ${titleOf(d.entry)}: ${howMany(d)}. To leave them out: ${again(d.entry)}`;
      return { text, own: `${text} ${missingOf(d)}` };
    }),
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

const NO_MAP = "Who is already a customer and who must never be contacted aren't confirmed: this client has no audience map";
/** What a yes is to when the client has no map: never the same as a map with nothing to say, which vouches for the plan. */
export const NO_MAP_PRINT = sha256(["no audience map"]);
/**
 * Whether Gate B says that the client has no map: always where real people are at stake, and on a simulated Clay when a
 * yes to this play was given on one that is gone.
 */
const missesMap = (f: Factory, play: PlayState): boolean =>
  !hasMap(f, play.client) && (f.config.clay === "live" || (["A", "B"] as const).some((gate) => (loadApproval(f, play, gate)?.shown?.[MAP_SAYS] ?? NO_MAP_PRINT) !== NO_MAP_PRINT));

/**
 * What both gates say of the client's audience map: first of all (tone "bad") whom a person agreed to leave out and is no
 * longer, with the plays that concerns; then every group it says to leave out and this play's plan doesn't, with the reject
 * command for that gate, whose later values aren't covered, and when Clay was read. The map can have changed since the plan
 * was approved, so Gate B says it again.
 */
export function notLeftOutLines(f: Factory, play: PlayState, gate: "A" | "B"): MapLine[] {
  if (play.deliverable !== "workflow") return [];
  const line = (text: string, tone: "warn" | "dim" | "bad" = "warn"): MapLine => ({ text: `Audience map: ${text}`, tone });
  /** Said here, and no reason to ask again when it changes: other plays, and when Clay was read. */
  const aside = (l: MapLine): MapLine => ({ ...l, own: null });
  try {
    const map = loadAudienceMap(f, play.client);
    const elsewhere = map ? null : mapElsewhere(f, play.client);
    const own = `${play.client}/${play.id}`;
    const others = () => behindSays(playsWithoutOptOuts(f, play.client), own).map((x) => aside(line(x)));
    if (!map) return elsewhere ? [line(`${elsewhere} (gw client audience map ${play.client})`), ...others()] : gate === "B" && missesMap(f, play) ? [line(`${NO_MAP} (gw client audience map ${play.client})`)] : [];
    // Nobody to name isn't nobody missed: both gates say that they can't tell, and what makes it known.
    if (map.away) return [line(`${awaySays(map)}. Until then nothing shows whom this play fails to leave out`), ...others(), aside(line(readAt(map), "dim"))];
    const o = map.optOuts;
    const [lost, ...alsoLost] = mapLost(map);
    // What a new reading of Clay found, before anybody has answered it.
    const behind = lost || unanswered(map) || map.entries.some((e) => exclusionOf(e.key) && e.parts?.some((p) => p.cut.was)) || (o?.settled && standing(o).news.some((x) => !x.unread)) ? behindSays(playsWithoutOptOuts(f, play.client), gate === "B" ? own : undefined) : [];
    const unread = map.entries.find((e) => neverKey(e.key) && e.flag?.kind === "unread")?.flag?.says ?? (o ? optOutUnchecked(o) : null);
    return [
      ...(lost ? [{ ...line([`${lost} (gw client audience map ${play.client}).`, ...behind].join(" "), "bad"), own: lost }, ...alsoLost.map((x) => line(`${x} (gw client audience map ${play.client}).`, "bad"))] : behind.map((x) => aside(line(x)))),
      ...(gate === "B" && unanswered(map) ? [{ ...line(`${unansweredSays(map)} (gw client audience map ${play.client})`), own: unansweredSays(map, true) }] : []),
      ...(gate === "B" && unread ? [line(`Never contact: ${unread}`)] : []),
      ...(gate === "B" ? groupsChanged(map).map((x) => line(x)) : []),
      ...notLeftOut(f, play, map, gate).map((x) => ({ ...line(x.text), ...(x.own ? { own: x.own } : {}) })),
      ...(o ? todayOnlySays(o) : []).map((x) => line(x)),
      aside(line(readAt(map), "dim")),
    ];
  } catch (e) {
    return [line((e as Error).message)];
  }
}

/** Who opted out and is reached by this plan, which gives no reason: "14 people who opted out aren't left out". */
function missedInShort(f: Factory, play: PlayState, map: AudienceMap): string[] {
  const applied = plannedOut(f, play, map);
  // One that leaves out only today's values misses nobody yet.
  const missed = applied ? notApplied(map, applied).filter((d) => neverKey(d.entry.key) && !d.why && !d.today && d.people !== 0) : [];
  if (!missed.length) return [];
  const who = missed.map((d) => (d.people === null ? `some ${d.entry.entityType}` : records(d.people, d.entry.entityType))).join(" and ");
  const one = missed.length === 1 && missed[0]!.people === 1;
  return [`${who} who ${missed.every((d) => d.entry.state === "confirmed") ? "" : "may have "}opted out ${one ? "isn't" : "aren't"} left out`];
}

/** What stands beside the prompt of who opted out: that nobody has said here who did, and how many of them this plan reaches. */
function optOutsInShort(f: Factory, play: PlayState, gate: "A" | "B"): string[] {
  if (play.deliverable !== "workflow") return [];
  const map = loadAudienceMap(f, play.client);
  if (map ? map.away : mapElsewhere(f, play.client) || (gate === "B" && missesMap(f, play))) return ["who opted out can't be told here"];
  return map ? [...(unanswered(map) ? ["who opted out isn't settled"] : []), ...missedInShort(f, play, map)] : [];
}

/**
 * Who the client says must be left out, before a plan that may contact anybody is approved: a gap or a changed audience in
 * its audience map (ORCHID-746). A client with no map is told so only where real people are at stake.
 */
function audienceMapLines(f: Factory, play: PlayState): MapLine[] {
  if (play.deliverable !== "workflow") return [];
  const next = `gw client audience map ${play.client}`;
  let said: string[];
  try {
    const map = loadAudienceMap(f, play.client);
    if (map ? map.away : mapElsewhere(f, play.client)) return notLeftOutLines(f, play, "A");
    if (map) {
      // As a yes is compared, line for line.
      const [warnings, notes, lost] = [audienceMapWarnings(map, true), audienceMapNotes(map, true), mapLost(map)];
      return [
        ...audienceMapWarnings(map).map((text, i): MapLine => ({ text: `Audience map: ${text} (${next})`, tone: "warn", own: warnings[i] })).filter((l) => !lost.includes(l.own!)),
        ...notLeftOutLines(f, play, "A"),
        ...audienceMapNotes(map).map((text, i): MapLine => ({ text: `Audience map: ${text}`, tone: "dim", own: notes[i] })),
      ];
    }
    said = f.config.clay === "live" ? [NO_MAP] : [];
  } catch (e) {
    said = [(e as Error).message];
  }
  return said.map((text) => ({ text: `Audience map: ${text} (${next})`, tone: "warn" }));
}

/** What a gate says of the client's audience map, from one reading: its lines, what of it stays beside the prompt, and a hash of what a yes is to. */
export interface MapAtGate {
  lines: MapLine[];
  short: string[];
  /** No map, one with nothing to say and one gw can't read are three different ones. Null when the gate doesn't ask the map. */
  print: string | null;
}
export function audienceMapAtGate(f: Factory, play: PlayState, gate: "A" | "B"): MapAtGate {
  const lines = gate === "A" ? audienceMapLines(f, play) : notLeftOutLines(f, play, "B");
  let short: string[];
  try {
    short = optOutsInShort(f, play, gate);
  } catch {
    short = ["who opted out can't be told here"]; // the lines say why
  }
  const own = lines.flatMap((l) => (l.own === null ? [] : [l.own ?? l.text]));
  return { lines, short: [...(lines.some((l) => l.tone === "bad") ? ["people you agreed to leave out no longer are"] : []), ...short], print: play.deliverable !== "workflow" ? null : hasMap(f, play.client) ? sha256([canonical(["a map", ...own])]) : NO_MAP_PRINT };
}

/** What the plan checks on the client's rules and field meanings leave to a person: a departure, or something gw can't tell (ORCHID-763). */
export function fieldMeaningLines(f: Factory, play: PlayState): ReviewLine[] {
  try {
    const dir = playDir(f, play);
    return [...meaningLines(dir), ...lateUses(dir)].map((text): ReviewLine => ({ text, tone: "warn" }));
  } catch (e) {
    return [{ text: `The client's rules and field meanings can't be read for this play: ${(e as Error).message}`, tone: "warn" }];
  }
}

/** What the person chose at Gate A for after go-live, so it isn't forgotten once this version works. */
export function laterLines(f: Factory, play: PlayState): ReviewLine[] {
  const later = chosenForLater(f, play);
  return later.length ? [{ text: "You chose these at Gate A for after go-live. This version doesn't do them:", tone: "heading" }, ...later.map((text): ReviewLine => ({ text: `  ${text}` }))] : [];
}

/**
 * Gate A of a play that went back to Plan by itself: why the person sees it again, and when the replan changed only
 * the "Who gets it" column, just those cells (GitHub #464). What was kept of their earlier approval is on the list.
 */
export function replannedLines(f: Factory, play: PlayState): ReviewLine[] {
  const r = play.replanned;
  if (!r?.unseen) return [];
  const out: ReviewLine[] = [{ text: r.why, tone: "warn" }];
  if (!r.rows?.length) return out;
  const dir = playDir(f, play);
  if (!existsSync(join(dir, "plan.md"))) return out;
  const now = planRows(readFileSync(join(dir, "plan.md"), "utf8"));
  if (!now) return out;
  type Row = { name: string; type: string | null; goes: Array<{ to: string; on: string | null }>; gets: string };
  const old: Row[] = r.rows.map((x) => ({ name: x.name, type: x.type, goes: x.goes.map((g) => ({ to: g.to, on: g.on })), gets: x.gets ?? "" }));
  const current: Row[] = now.map((x) => ({ name: x.name, type: x.type, goes: x.goes.map((g) => ({ to: g.to, on: g.on })), gets: x.gets ?? "" }));
  const shape = (rows: Row[]) => JSON.stringify(rows.map((x) => [x.name, x.type, x.goes.map((g) => [g.to, g.on])]));
  if (shape(old) !== shape(current)) return out;
  const changed = old.filter((x, i) => x.gets !== (current[i]?.gets ?? ""));
  if (!changed.length) return out;
  out.push({ text: 'In the Graph table, only "Who gets it" changed from the plan you approved:', tone: "heading" });
  for (const x of changed) out.push({ text: `  ${x.name}: ${x.gets || "—"} → ${current.find((n) => n.name === x.name)?.gets || "—"}`, tone: "warn" });
  return out;
}

/** That the client's rep list changed after this play was built, and which files stay out of git because they name a rep, for Gate B and wherever a published play is shown. */
export function repsChangedLines(f: Factory, play: PlayState): ReviewLine[] {
  const text = repsChangedLine(f, play);
  const kept = keptRepsLine(f, play);
  return [...(text ? [{ text, tone: "warn" as const }] : []), ...(kept ? [{ text: kept }] : [])];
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
  sentToBuild: { finding: string | null; text: string; kept?: { by: "build" | "person"; reason?: string } }[];
  fixed: { finding: string | null; text: string }[];
  /** Ruled on, not raised again by a later passing run, and Build changed nothing in the draft for it. */
  ruledUnchanged?: { finding: string | null; text: string; by: "build" | "person"; reason?: string }[];
  /** Everything the person typed at Gate A, oldest first, with the assertions that test the answers in it. No assertion tests the rest of a comment. */
  gateAComments: GateAComment[];
  /** They wrote something at Gate A, and it only said yes or that there are no past results. */
  onlyYesAtA?: true;
  /** What was built, to read those comments against: the draft's steps by name, from the signed snapshot. Empty when it doesn't record them. */
  builtSteps: string[];
  /** What became of each change the person asked for, from the signed snapshot, the oldest first (kept-draft.ts). Every gate screen shows them first, with keptDraftLines. */
  keptDraft?: KeptDraft[];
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

export const csvRowsLine = ({ rows, files }: { rows: number; files: string[] }): string =>
  `${rows} of the tested rows ${rows === 1 ? "is" : "are"} from ${files.length ? `${files.length === 1 ? "a CSV file" : `${files.length} CSV files`} that an agent named and uploaded (${files.slice(0, 3).map(fileNamed).join(", ")}${files.length > 3 ? `, and ${files.length - 3} more` : ""})` : "a CSV file that Greenware has no receipt for"}. Greenware can't show that it is a person's own list, so ${rows === 1 ? "it isn't counted as a real record: check that you know that row" : "they aren't counted as real records: check that you know those rows"}`;
export const ownRowsLine = (rows: number): string => `${rows} of the real records ${rows === 1 ? "is a row" : "are rows"} of your own ${TEST_ROWS_DIR}/ CSV file, as you saved it`;
export const runRowsLine = (rows: number): string => `${rows} of the tested rows ${rows === 1 ? "is a copy of an earlier run" : "are copies of earlier runs"}. Clay doesn't say what ${rows === 1 ? "that run was" : "those runs were"} started on, so ${rows === 1 ? "it" : "they"} may hold data somebody typed and ${rows === 1 ? "isn't counted as a real record" : "aren't counted as real records"}: check that you know ${rows === 1 ? "that row" : "those rows"}`;

const STATUS_WORDS = /\b(passed|step[-_ ]tested|failed|unverified)\b/gi;

/** verification.md, audit.md and contract.json against the validated JSON: any line the person might read that says something else. */
function findMismatches(dir: string, verification: Verification, audit: AuditRecord | null, contract: Contract | null, publishes: string | null): string[] {
  const out: string[] = [];
  const md = readable(join(dir, "verification.md")) ?? "";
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
  const prose = readable(join(dir, "audit.md"));
  if (audit && prose !== null) {
    const verdict = /^## Verdict[ \t]*$([\s\S]*?)(?=^## |$(?![\s\S]))/m.exec(prose)?.[1] ?? "";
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
  const rulings = play ? currentRulings(f, play) : { accepted: [], sent: [], fixed: [], kept: [], other: 0 };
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
      const on = [...rulings.accepted, ...rulings.sent, ...rulings.fixed, ...rulings.kept].filter((x) => x.stage === "verify");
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
    sentToBuild: rulings.sent.map(({ finding, text, kept }) => ({ finding, text, ...(kept ? { kept } : {}) })),
    fixed: rulings.fixed.map(({ finding, text }) => ({ finding, text })),
    ...(rulings.kept.length ? { ruledUnchanged: rulings.kept.map(({ finding, text, kept }) => ({ finding, text, ...kept! })) } : {}),
    gateAComments: gateAComments(f, ref, contract.value),
    ...(onlyYes(loadApproval(f, ref, "A")?.comment?.trim() || "?") ? { onlyYesAtA: true as const } : {}),
    builtSteps: Object.entries(snap?.draftNodes ?? {}).filter(([id, n]) => id !== "(edges)" && n.name).map(([, n]) => n.name),
    ...(snap?.keptDraft?.length ? { keptDraft: snap.keptDraft } : {}),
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

// A new line at a gate goes into a section of gate-block.ts, which every screen draws; none goes in here or in a view.
export { gateBLines, gateReviewLines } from "./gate-block.ts";
