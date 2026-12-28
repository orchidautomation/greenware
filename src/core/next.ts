import { existsSync } from "node:fs";
import { join } from "node:path";
import { auditAgain, auditProblem } from "./audited.ts";
import { buildFixableFindings, draftHalfChanged, draftMayStand, fixableFindings, noBuildLoopLeft, stoppedOn } from "./checks.ts";
import { rebuildCommand } from "./freeze.ts";
import { readSnapshot, recordAgain } from "./snapshot.ts";
import { suppressionListDrift } from "./suppression.ts";
import { clientDir, type Factory } from "./factory.ts";
import { confirmedOpening } from "./confirmed.ts";
import { toolSends } from "./draft-reach.ts";
import { loadCutCounts, loginExpired, missingAudiences } from "./cuts.ts";
import { type GateAList, gateAList } from "./gate-asks.ts";
import { oneLine } from "./reasons.ts";
import { isNumberName } from "./open-decisions.ts";
import { SETUP_USES_IT } from "../clay/answers.ts";
import { neverOnCommand } from "./gate-steps.ts";
import { hasApprovedCopy } from "./approved-files.ts";
import { gateApprovalProblem, gateBStandards, hasPendingRulings, isGateApproved, keptTables, keptTodos, listedAfterGateA, loadApproval, NEEDS_RULING, openDecisions, pendingRulings, publishSent, STALE_GATE_B } from "./gates.ts";
import { assertionsWithoutPathNode, goLiveNeedsReplan } from "./upgrade.ts";
import { gateReplan, replanByReject, replanSummary } from "./gate-replan.ts";
import { newPlanCommand } from "./made-guard.ts";
import { sendReplan } from "./send-to.ts";
import { NO_SNAPSHOT, reportHash } from "./verify-evidence.ts";
import { pickUpStep } from "./pick-up.ts";
import { gateReviewFiles } from "./review.ts";
import { heldStep, isHeld, unfinishedMove } from "./hold.ts";
import { unconfirmedGate } from "./journal.ts";
import { driverOf, holderName, inspectRun, openAttempt, pausedDriver, type RunInspection, unrun, unsure } from "./lease.ts";
import { clockTime, diedLongAgo, gaveUp, longDead, loginCommand, lookFirst, waiterAlive, pendingWait } from "./wait-out.ts";
import { buildsFunction, stageDef } from "./pipeline.ts";
import { notAgain } from "./same-stop.ts";
import { exportCommands, gateBWays } from "./gate-b-ways.ts";
import { recordedLiveSiblings } from "./live-workflows.ts";
import { playDir, refString } from "./play.ts";
import { assumedAnswers, expectFlag, loadQuestions, openQuestions } from "./questions.ts";
import { BuildRecord, type PlayState, type PlayWait } from "./schemas.ts";
import { PERSON_LOOKS, SEARCH_ENDED } from "./searches.ts";
import { ideaCommandLine } from "./secrets.ts";
import { RESULT_NODE } from "./validate.ts";
import { planListsMissing } from "./suppression.ts";
import { SECRET_PLACE } from "./todo-values.ts";
import { gateBNeeds, owedSummary, owedTodos } from "./owed.ts";
import { draftLacks, loadPrereqs, loadSetup, missingWords, notNeededWhen, pendingBuildTodos, personTodos, type PublishStop, publishStop, setupLost, SETUP_WITHOUT_COPY, OWED_STOP } from "./setup.ts";
import { recreateCommand, settleSignal, SIGNAL_STOP, signalNow } from "./engine-signals.ts";
import { MADE_EVENTS_STOP } from "./made-events.ts";
import { type EarlierPublish, earlierPublish } from "./earlier-publish.ts";
import { LIVE_ALREADY, WENT_LIVE } from "./live-version.ts";
import { CANT_TELL, conversionOnRecord, MADE_BEFORE } from "./conversion.ts";
import { checkedItems, sourceKnown } from "./check.ts";
import { isStopped, partOfIt, type PauseRecord, standingPause } from "./pause-record.ts";
import { CANT_FINISH, DELETED, LIVE_UNANSWERED, NEVER_SHOWN, NOTHING_DONE, NOT_APPROVED, buildAgain, endPlay, leftOf, newPlay, pauseCommand } from "./way-on.ts";
import { readLedger } from "./ledger.ts";
import { ALREADY_DECIDED, earlierPublishes, GO_LIVE_REFUSED, CUT_OFF, MAY_LAND, NO_ACCESS, notLiveCommand, reopenForDraft, SAME_REFUSAL, UNCLEAR, UNDECIDED } from "./publish-refusal.ts";
import { blockedOnPlan, BUILD_BLOCKED, settledIds } from "./blocked-build.ts";

/**
 * The one next step for a play, for every view: the CLI prints it as `next: <reason> → <command>` when that
 * fits, and wraps a long reason with the command and each alternative on its own line; `--json` output carries
 * it as is. `needsHuman: true` means only a person can take the step (answers, a
 * gate decision, a ruling): an agent asks the user and passes their words on, it never decides for them.
 * `review` lists play-relative files the person should read first. Read-only: nothing here writes.
 */
export interface Next {
  action: NextAction;
  /** The command to run (placeholders in <angle brackets>), or null when there is nothing to run, or when there are several ways on and gw recommends none: `alternatives` has each (waysOf). */
  command: string | null;
  needsHuman: boolean;
  reason: string;
  /** Files in the play folder to review before deciding. */
  review?: string[];
  alternatives?: Next[];
  /** At Gate A: everything approving needs from the person, each with the flag or the ruling that answers it, and what approving accepts by itself. An agent shows them all of it and passes on only what they agree to. */
  gate?: GateAList;
  /** What fetches the play's results, at Gate B (once it is live) and when it is done. Absent when `gw export` has nothing to read. */
  results?: string[];
  /** Set when the play waits at a gate its approval would refuse until it's replanned (gateReplan). */
  replan?: true;
  /** When this command is the one to run, as "to …". Set on the step and its alternatives when gw can't tell which fits: a person chooses, and a view with room for one command shows `gw show`, which names each case. */
  when?: string;
}

export type NextAction =
  | "run"
  | "open_tab"
  | "wait"
  | "attend"
  | "retry"
  | "record_todo"
  | "resolve_call"
  /** End the play: the step when it can't finish, once the person has looked in Clay; else only ever beside another way on. */
  | "stop"
  /** Stop what runs now that nobody approved, before anything else is decided about it. */
  | "pause"
  /** See what runs in Clay: a pause or a resume of a finished play didn't get through. */
  | "check"
  | "answer"
  | "supply_list"
  | "rule"
  | "approve_gate"
  | "reject_gate"
  | "accept_or_reopen"
  | "fix_findings"
  | "reopen"
  | "reword"
  /** This play can't go on; the same words start another. */
  | "new_play"
  | "logs"
  | "resume"
  /** Sign the client in to Clay again: the step it holds up is the first alternative. */
  | "login"
  /** A file of the play or its client can't be read (gw doctor names it). */
  | "repair"
  | "none";

/** How the reason starts for a play whose window is there but paused. */
export const WINDOW_PAUSED = "its window in Herdr is paused";

const GATE_B_FILES = ["audit.md", "verification.md"];
const GATE_A_FILES = ["spec.md", "contract.json", "plan.md", "requirements.json"];

function existing(f: Factory, play: PlayState, files: string[]): string[] {
  const dir = playDir(f, play);
  return files.filter((x) => existsSync(join(dir, x)));
}

function cut(text: string, max = 300): string {
  // Often an agent's words, on their way to a terminal.
  const t = oneLine(text);
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** The first error of the current stage's last attempt that ran to an outcome, else the status message. */
function firstError(play: PlayState): string {
  const last = [...play.attempts].reverse().find((a) => a.stage === play.stage && a.outcome && a.outcome !== "interrupted" && a.outcome !== "success");
  return cut(last?.errors[0] ?? play.statusMessage ?? `${stageDef(play.stage).title} stopped`);
}

/**
 * The steps of a function that no test ran, as Verify's last attempt named them (functionEvidenceErrors); null when it
 * stopped on something else. `sends`: those of them known to send or write outside Clay, which no test may run
 * (test-guard.ts), so nothing gets them through Verify as they are.
 */
function untestedSteps(f: Factory, play: PlayState): { names: string; rowless: boolean; sends: string | null } | null {
  for (const e of play.attempts.at(-1)?.errors ?? []) {
    const [, kind, names] = /^No completed (.+) every function group member on the reviewed snapshot\. No test ran (".+")$/.exec(e) ?? [];
    if (!names) continue;
    const outside = Object.entries(readSnapshot(f, play).snap?.draftNodes ?? {}).filter(([, n]) => n.tools?.some(toolSends)).map(([id, n]) => JSON.stringify(n.name || id));
    const sends = outside.filter((name) => names.split(/(?<="), (?=")/).includes(name));
    // A function started by hand has no source of real rows: Verify counts any row there, and a test of one step.
    return { names: cut(names, 120), rowless: /\bnode test covers$/.test(kind!), sends: sends.length ? cut([...new Set(sends)].join(", "), 120) : null };
  }
  return null;
}

/** When the stage stopped on a call gw holds back for a known time (an earlier test run Clay hasn't listed yet): until when. Null for any other stop. */
function heldUntil(play: PlayState, now = Date.now()): string | null {
  const last = [...play.attempts].reverse().find((a) => a.stage === play.stage && a.outcome && a.outcome !== "interrupted" && a.outcome !== "success");
  const error = last?.errors[0] ?? "";
  // `allowedClasses` marks gw's own refusal of a call.
  const seconds = error.includes('"allowedClasses"') ? /"retryAfterSeconds":\s*(\d+)/.exec(error)?.[1] : undefined;
  if (!seconds || !last?.endedAt) return null;
  const left = Math.ceil((Date.parse(last.endedAt) + Number(seconds) * 1000 - now) / 1000);
  if (left <= 0) return "an earlier test run has had its time to show in Clay";
  return `wait ${left} seconds (until ${clockTime(now + left * 1000, now)}): what an earlier test run did isn't known yet, and nothing new starts before that`;
}

/** What a plain approval accepts, for the agent to say before the person approves. */
const acceptsNote = (list: GateAList | null): string =>
  [
    list?.risks.length ? (list.risksSaid === "unsaid" ? `; tell the user first: ${list.risks.join("; ")}` : `; tell the user first what the plan itself says: ${list.risks.join("; ")}`) : "",
    list?.agreed?.state === "unchecked" ? "; tell the user first: This plan doesn't say whether it leaves out anything they asked for or agreed to, so gw didn't check that" : "",
    list?.agreedSays?.marked.length ? `; not everything the user asked for or agreed to has a place in the plan, so tell them each before they decide: ${list.agreedSays.marked.join("; ")}` : "",
    list?.agreedSays?.facts.length ? `; tell the user once, as a plain fact: ${list.agreedSays.facts.join("; ")}` : "",
    list?.kept.length ? `; kept from the user's earlier approval, and given again by the next one, so tell them: ${list.kept.map((x) => x.text).join("; ")}` : "",
    list?.settled ? `; the plan keeps answers from Clarify and doesn't ask again, so read the user each: ${list.settled.lines.join("; ")}` : "",
    list?.accepts.length ? `; approving also accepts, so tell the user first: ${list.accepts.map((x) => x.what).join("; ")}` : "",
  ].join("");

/** The Verify report Gate B approves is the one Verify's evidence checks passed (the same test decideGate applies). */
function verifiedReport(f: Factory, play: PlayState): boolean {
  if (play.deliverable !== "workflow") return true;
  try {
    return Boolean(play.verifiedReportHash) && reportHash(f, play) === play.verifiedReportHash;
  } catch {
    return false;
  }
}

const snapshotId = (f: Factory, play: PlayState): string => readSnapshot(f, play).snap?.snapshotId ?? "?";

/** Steps that go on to call Clay, so an expired login stops them. */
const CALLS_CLAY: ReadonlySet<NextAction> = new Set(["approve_gate", "rule", "run", "open_tab"]);

export function nextStep(f: Factory, play: PlayState, run?: RunInspection): Next {
  const n = personFirst(f, play, notAgain(f, play, asPublishSaid(f, play, stepFor(f, play, run))), run);
  if ((play.status !== "gate" && play.status !== "ready") || !CALLS_CLAY.has(n.action) || !loginExpired(f, play.client)) return n;
  const { alternatives = [], ...held } = n;
  return {
    action: "login",
    command: `gw client login ${play.client}`,
    needsHuman: true,
    reason: `${play.client}'s Clay login expired, and ${play.status === "gate" ? "approving" : "the next run"} needs it: the user signs in again in their own terminal first`,
    ...(n.review ? { review: n.review } : {}),
    alternatives: [held, ...alternatives],
  };
}

/** A quoted comment a shell reads as nothing but words. A step's name can be in one, so any other becomes a placeholder. */
const PLAIN_WORDS = /^"[\w .,:;()/'-]+"$/;

/**
 * The commands a stop's own text names as ways on, whole, in its order. One named without its play or comment gets them.
 * One inside quotes is part of a name, such as a step's in Clay, and counts only when the text holds no other. Another
 * play's command is never this play's way on.
 */
export function waysNamed(play: PlayState, message = play.statusMessage ?? ""): string[] {
  const said = commandsIn(play, message.replace(/(?<!--(?:comment|value|looked) )"(?!<)[^"]*"/g, '""'));
  return said.length ? said : commandsIn(play, message);
}

function commandsIn(play: PlayState, message: string): string[] {
  const ref = refString(play);
  return [...message.matchAll(/\bgw (?:(retry)\b(?:(?: [\w-]+\/[\w-]+)?( --looked \w+))?|(reopen)(?: [\w-]+\/[\w-]+)?(?: --gate ([AB]))(?: --comment ("[^"]*"))?|todo done \S+ [^\s;,]*[^\s;,.](?: --value (?:"[^"]*"|'[^']*')| --no-value)?|client resolve-call \S+ \S+ (?:did-not-happen|happened|"<[^"]*>")|client login [\w-]+)/g)].filter((m) => (/^gw (?:retry|reopen) ([\w-]+\/[\w-]+)/.exec(m[0])?.[1] ?? ref) === ref).map((m) =>
    m[1] ? `gw retry ${ref}${m[2] ?? ""}` : m[3] ? `gw reopen ${ref} --gate ${m[4]} --comment ${m[5] && PLAIN_WORDS.test(m[5]) ? m[5] : '"<what to re-check>"'}` : m[0]);
}

/** What a command does, whatever its words: `gw reopen acme/p --gate B`. */
const does = (command: string | null) => command?.split(/ --(?:comment|value|no-value|from)\b| did-not-happen| "</)[0] ?? "";

/**
 * A stop at Publish says how to go on, and the next step is one of the ways it names, so the two never differ: a retry
 * its text doesn't name would only stop there again. What a person owes is read anew instead (owedAtPublish), and so is
 * what they look for in Clay (lookFirst): once that is settled, the code in the text is refused.
 */
function asPublishSaid(f: Factory, play: PlayState, n: Next): Next {
  if (play.stage !== "publish" || (play.status !== "blocked" && play.status !== "manual") || publishWaits(f, play) || (OWED_STOP.test(play.statusMessage ?? "") && earlierPublish(f, play))) return n;
  const gone = approvalGone(f, play);
  if (gone && (gone.edited || gone.command === n.command)) return n;
  // Stopping what runs unapproved, or ending a play that can't finish, is wayOnStep's: the text names those too, and they come first.
  if (n.action === "pause" || n.action === "stop") return n;
  const [first, ...rest] = waysNamed(play);
  if (!first || [first, ...rest].some((c) => does(c) === does(n.command) || c.includes(" --looked "))) return n;
  const reason = cut((play.statusMessage ?? "").replace(/^Publish: /, ""), 400);
  return { action: first.startsWith("gw reopen") ? "reopen" : first.startsWith("gw todo") ? "record_todo" : first.startsWith("gw retry") ? "retry" : first.startsWith("gw client login") ? "login" : "resolve_call", command: first, needsHuman: true, reason, ...(n.review ? { review: n.review } : {}) };
}

const SAID_IT = "what became of the publish that got no answer is on record now: this reads Clay first, then goes on";
/** The play's message names a call to record, and a person has since said it did not happen: saying so again is refused, so the next step is a retry. */
function saidWhatClayShows(f: Factory, play: PlayState): boolean {
  const id = /gw client resolve-call \S+ (\S+)/.exec(play.statusMessage ?? "")?.[1];
  if (!id) return false;
  const { calls, resolved } = readLedger(f, play.client);
  return [...calls, ...resolved].some((c) => c.callId === id && c.resolution?.outcome === "did-not-happen");
}

/** What a person has to look for in Clay and can't record: `gw retry` takes the code from the play's message, so nothing goes on unread. */
const afterLooking = (play: PlayState, why: string): Omit<Next, "action"> => ({
  command: `gw retry ${refString(play)} --looked "<the code in its message>"`,
  needsHuman: true,
  reason: `${cut(why.replace(/, then gw retry \S+ --looked \S+\. .*$/, ""), 600)}. Only the user says that they looked. If they can't tell, the play waits and nothing is sent`,
  alternatives: [{ action: "logs", command: `gw logs ${refString(play)}`, needsHuman: false, reason: "what it was doing" }],
});

/** The step of a play that waits by itself, or for a login (wait-out.ts). */
function waitStep(f: Factory, play: PlayState): Next | null {
  const w = pendingWait(play);
  const ref = refString(play);
  // gw was killed while it asked Clay to publish: a retry alone stops here again until a person has said what Clay shows.
  if (play.status === "blocked" && play.stage === "publish" && play.statusMessage?.includes(CUT_OFF)) {
    const call = /gw client resolve-call \S+ \S+/.exec(play.statusMessage)?.[0];
    if (saidWhatClayShows(f, play)) return { action: "retry", command: `gw retry ${ref}`, needsHuman: false, reason: SAID_IT };
    return {
      action: "resolve_call",
      command: call ? `${call} did-not-happen` : null,
      needsHuman: true,
      reason: `${cut(play.statusMessage.replace(/^Publish: /, "").split(". Look for it in Clay")[0]!, 400)}. The user looks in Clay and declines the request if it waits there; only they record that nothing went live, and then gw retry publishes`,
      alternatives: [{ action: "retry", command: `gw retry ${ref}`, needsHuman: false, reason: "when they approved it in Clay and a version is live, or once it is recorded: it reads Clay first" }],
    };
  }
  const open = lookFirst(f, play);
  if (open?.record) {
    return { action: "resolve_call", command: open.record, needsHuman: true, reason: `${cut(open.why.split(", record what you find")[0]!, 300)} first: only the user says what they found, and gw retry goes on once it is recorded. If they can't tell, the play waits and nothing is sent`, alternatives: [{ action: "logs", command: `gw logs ${ref}`, needsHuman: false, reason: "what it was doing" }] };
  }
  if (open) return { ...afterLooking(play, open.why), action: "retry" };
  const said = play.status === "blocked" && /, but (Clay now shows .*?), so nothing is sent again by itself\. If it didn't happen: (gw client resolve-call \S+ \S+) did-not-happen/.exec(play.statusMessage ?? "");
  if (said) {
    return { action: "resolve_call", command: `${said[2]} "<happened or did-not-happen>"`, needsHuman: true, reason: `${cut(play.statusMessage!.split(", so nothing is sent again by itself")[0]!, 500)}. The user looks in Clay and answers again, with --use and the id when Clay shows what it made; then gw retry goes on`, alternatives: [{ action: "retry", command: `gw retry ${ref}`, needsHuman: false, reason: "once it is answered, or put right in Clay: it reads Clay first" }] };
  }
  if (gaveUp(play)) return { action: "retry", command: `gw retry ${ref}`, needsHuman: true, reason: cut(play.statusMessage ?? "", 400), alternatives: [{ action: "logs", command: `gw logs ${ref}`, needsHuman: false, reason: "what it was doing" }] };
  if (!w) return null;
  const reason = play.statusMessage ?? "";
  // The next try stops on what a person still owes, so that is said with the wait, not after it.
  const owes = owedAtPublish(f, play);
  if (w.kind === "login") {
    const login: Next = { action: "login", command: loginCommand(play, w.source), needsHuman: true, reason, alternatives: [{ action: "retry", command: `gw retry ${ref}`, needsHuman: false, reason: "tries now, once you've signed in" }] };
    return owes ? { ...login, reason: `${reason}. Publish needs this from the user too: ${owes.reason}`, alternatives: [{ action: owes.action, command: owes.command, needsHuman: true, reason: "what Publish still needs from the user, before or after they sign in" }, ...login.alternatives!] } : login;
  }
  const on = goesOnAfterWait(f, play, w, reason);
  // Nothing has to be retried: what sits the wait out, or this command, goes on once it is recorded.
  return owes ? { ...owes, reason: `${owes.reason}. The play also waits by itself: ${reason}`, alternatives: [{ ...on, reason: "once it is recorded: the play goes on when the wait is over" }, ...(owes.alternatives ?? []).filter((a) => a.action !== "retry")] } : on;
}

/** What goes on with a play that waits by itself: nothing to do while something sits the wait out, else what starts it. */
function goesOnAfterWait(f: Factory, play: PlayState, w: PlayWait, reason: string): Next {
  const ref = refString(play);
  if (waiterAlive(w) || (f.config.runner === "herdr" && !unrun(f, play))) return { action: "wait", command: `gw wait ${ref}`, needsHuman: false, reason };
  if (f.config.runner === "herdr") return { action: "open_tab", command: `gw herdr open ${ref}`, needsHuman: false, reason: `${reason}. That time has passed and nothing is running it: this goes on with it` };
  return { action: "run", command: `gw run ${ref} --detach`, needsHuman: false, reason: `${reason}. Nothing sits this wait out now: this tries at once, and the next gw run or the board goes on with it when it is due` };
}

/** Whether `gw pause` ran on this play and wasn't undone. What it couldn't stop it said itself, so asking for it again gets nobody on. */
function pausedOnce(f: Factory, play: PlayState): boolean {
  try {
    const was = standingPause(f, play);
    return was !== null && !was.resuming;
  } catch {
    return false;
  }
}

/** That gw paused it while another version was live than the one on record now, as gw resume says from what Clay shows. */
function pausedOnOther(play: PlayState, was: PauseRecord): string {
  const now = play.wentLive;
  const then = was.states.find((x) => x.workflowId === now?.workflowId)?.publishedSnapshotId;
  return !now || !then || then === now.snapshotId ? "" : `. When gw paused it, another version was live in Clay (snapshot ${then}); the approved one is snapshot ${now.snapshotId}, and gw resume lists what differs`;
}

/** The step of a finished play that gw pause still has stopped, or that a pause or resume left half-way: it is live, and what runs is a person's to say. */
export function pausedStep(f: Factory, play: PlayState): Next | null {
  if (play.status !== "done") return null;
  const ref = refString(play);
  try {
    const was = standingPause(f, play);
    if (was && !isStopped(was)) {
      const ways: Next[] = [
        { action: "resume", command: `gw resume ${ref}`, needsHuman: true, reason: "when all of it should run: it starts what is still paused" },
        { action: "pause", command: pauseCommand(play), needsHuman: true, reason: "when none of it should run" },
      ];
      return { action: "check", command: `gw check ${play.client}`, needsHuman: true, reason: `published, and ${partOfIt(play.client, was)}`, alternatives: ways };
    }
    // The last gw check found it running all the same, which the inbox says.
    if (was && checkedItems(f, play.client).some((x) => x.key === `drift:${ref}:unpaused`)) return null;
    return was && { action: "resume", command: `gw resume ${ref}`, needsHuman: true, reason: `published, and still paused by gw's record (${was.by}, ${was.pausedAt.slice(0, 10)}): nothing starts it until the user resumes it${pausedOnOther(play, was)}` };
  } catch (e) {
    return { action: "pause", command: pauseCommand(play), needsHuman: true, reason: `published, and whether it is still paused can't be told: ${cut((e as Error).message, 300)}` };
  }
}

/** What a retry does with the approved version live and not on record yet. */
const RECORDS_IT = "Leave it live. Once the user has looked at it in Clay, retry reads it again, and records it without publishing";

/** The step after a stop at Publish that neither a retry nor a rebuild of this draft gets past (way-on.ts). */
function wayOnStep(f: Factory, play: PlayState, msg: string): Next | null {
  const said = msg.replace(/^Publish: /, "");
  if (msg.includes(DELETED)) {
    const workflow = said.slice(0, said.indexOf(` ${DELETED}`));
    return { action: "reopen", command: buildAgain(play), needsHuman: true, reason: `${workflow} ${DELETED}: the user reopens Gate B, Build makes it again, and they approve again`, ...(msg.includes(endPlay(play)) ? { alternatives: [{ action: "stop" as const, command: endPlay(play), needsHuman: true, reason: "when nothing should run in its place: it ends the play" }] } : {}) };
  }
  const made = msg.includes(CANT_TELL) && /gw client resolve-call \S+ \S+ happened/.exec(msg)?.[0];
  if (made) {
    return {
      action: "resolve_call",
      command: made,
      needsHuman: true,
      reason: `${cut(said.split(". Nothing was recorded")[0]!, 400)}. Only the user says so, once they have looked in Clay; then gw retry records it`,
      alternatives: [
        { action: "retry", command: `gw retry ${refString(play)}`, needsHuman: false, reason: "once it is recorded: it reads Clay first" },
        { action: "stop", command: endPlay(play), needsHuman: true, reason: "when that function isn't this play's: it ends the play" },
      ],
    };
  }
  if (msg.includes(MADE_BEFORE)) {
    return {
      action: "retry",
      command: `gw retry ${refString(play)}`,
      needsHuman: true,
      reason: `${cut(said.split(". Nothing is sent")[0]!, 400)}. Only the user can delete it, in Clay, when it shouldn't be used: once they have, retry goes on`,
      alternatives: [{ action: "stop", command: endPlay(play), needsHuman: true, reason: "when that function should stay: it ends the play" }],
    };
  }
  // Build made this group, and somebody took it apart: a retry only finds it gone again.
  const group = msg.includes("The tested function group isn't in ") && /gw reopen \S+ --gate B --comment "[^"]*"/.exec(msg)?.[0];
  if (group) return { action: "reopen", command: group, needsHuman: true, reason: `${cut(said.split(". Nothing was published")[0]!, 400)}: the user reopens Gate B, Build makes it again, and they approve again`, alternatives: [{ action: "stop", command: endPlay(play), needsHuman: true, reason: "when what they made of it in Clay should stay: it ends the play" }] };
  // The approved version runs, and a read got no answer: there is nothing to stop or unpublish.
  if (msg.includes(LIVE_UNANSWERED)) {
    return { action: "retry", command: `gw retry ${refString(play)}`, needsHuman: true, reason: `${cut(said.split(". gw recorded nothing")[0]!, 400)}. ${RECORDS_IT}`, alternatives: [{ action: "logs", command: `gw logs ${refString(play)} --json`, needsHuman: false, reason: "the stage's events" }] };
  }
  // It runs now, whatever they decide about it, so stopping it comes first.
  if (msg.includes(pauseCommand(play))) {
    const what = cut(said.split(/\. (?:gw recorded nothing|Nothing was recorded)/)[0]!, 400);
    const reopen = msg.includes(NEVER_SHOWN) && /gw reopen \S+ --gate B --comment "[^"]*"/.exec(msg)?.[0];
    const goesOn = reopen
      ? { action: "reopen" as const, command: reopen, needsHuman: true, reason: "once the user has unpublished it in Clay: Build makes it again, and they approve again" }
      : { action: "retry" as const, command: `gw retry ${refString(play)}`, needsHuman: true, reason: "once the user has unpublished it in Clay, or put it right there: it reads Clay first" };
    const ends = { action: "stop" as const, command: endPlay(play), needsHuman: true, reason: "when that version should stay: it ends the play" };
    const once = reopen
      ? `${what}. Only the user can unpublish it, in Clay: once they have, they reopen Gate B, Build makes it again, and they approve again`
      : `${what}. Only the user can unpublish it, in Clay, or put it right there: once they have, retry goes on`;
    return pausedOnce(f, play)
      ? { ...goesOn, reason: once, alternatives: [ends] }
      : { action: "pause", command: pauseCommand(play), needsHuman: true, reason: `${what}. It runs like that now, so the user pauses it first`, alternatives: [goesOn, ends] };
  }
  if (msg.includes(CANT_FINISH)) {
    // What is live that nobody approved comes first, whole: the rest may be cut.
    const left = leftOf(said)?.replace(/: delete (it|them) in Clay if /, ": only the user can delete $1, in Clay, if ");
    return {
      action: "stop",
      command: endPlay(play),
      needsHuman: true,
      reason: `${left ? `${oneLine(left)}. ` : ""}${cut(said.split(new RegExp(`\\.+ ${NOTHING_DONE}`))[0]!, 400)}. ${CANT_FINISH}, so the user ends it: the way on is a new play`,
      alternatives: [{ action: "new_play", command: newPlay(play), needsHuman: true, reason: "to have it built again, once this one is ended" }],
    };
  }
  return null;
}

const SIGNATURE = /failed signature verification/;
/** Why an approved play at Publish has no approval that counts, before anything else is said about it, and what a person runs. */
export function approvalGone(f: Factory, play: PlayState): { problem: string; command: string; edited: boolean; gate: "A" | "B" } | null {
  if (play.stage !== "publish" || play.deliverable !== "workflow") return null;
  const gate = !isGateApproved(f, play, "A") ? "A" : !isGateApproved(f, play, "B") ? "B" : null;
  if (!gate) return null;
  const problem = gateApprovalProblem(f, play, gate);
  const edited = SIGNATURE.test(problem);
  const first = waysNamed(play, problem)[0];
  return { problem, edited, gate, command: (edited ? null : first) ?? `gw ${play.status === "ready" ? "run" : "retry"} ${refString(play)}` };
}

/** An engine-signed file was edited by hand: the engine ignores it, and refuses to write over it, until the edit is undone or the gate approved again. */
const editedStep = (play: PlayState, problem: string, gate: "A" | "B"): Next => ({
  action: play.status === "ready" ? "run" : "retry",
  command: play.status === "ready" ? `gw run ${refString(play)} --detach` : `gw retry ${refString(play)}`,
  needsHuman: true,
  reason: `${cut(problem.replace(/^Publish: /, "").split(". ")[0]!, 160)}: the user undoes the edit (restores the values that were changed), then retries; a to-do is recorded with gw todo done, never by hand`,
  alternatives: [{ action: "reopen", command: `gw reopen ${refString(play)} --gate ${gate} --comment "<the user's ruling>"`, needsHuman: true, reason: `when the edit can't be undone: review and approve Gate ${gate} again` }],
});

const goneStep = (f: Factory, play: PlayState, gone: NonNullable<ReturnType<typeof approvalGone>>): Next =>
  gone.edited
    ? editedStep(play, gone.problem, gone.gate)
    : { action: gone.command.startsWith("gw reopen") ? "reopen" : "retry", command: gone.command, needsHuman: true, reason: `${cut(gone.problem.split(/: gw reopen /)[0]!, 300)}: running it only stops there`, review: existing(f, play, gone.gate === "A" ? GATE_A_FILES : GATE_B_FILES) };

/**
 * What a person still owes before Publish, where that is what stops it. Not while an approval doesn't count, nor while
 * the plan holds a list (listedAfterGateA), since a new plan asks again. After an earlier publish the stop itself says
 * what comes first: Clay may show it live, and then it is only recorded.
 */
export function publishWaits(f: Factory, play: PlayState): PublishStop | null {
  if (play.stage !== "publish" || play.deliverable !== "workflow" || !isGateApproved(f, play, "A") || !isGateApproved(f, play, "B") || listedAfterGateA(f, play)) return null;
  const owed = publishStop(f, play);
  return owed && (OWED_STOP.test(play.statusMessage ?? "") || !earlierPublishes(f, play).workflowId) ? owed : null;
}

/** What stops an approved play at Publish before it has run again, in one sentence for the board and the inbox. Null when nothing does. */
export function publishNeeds(f: Factory, play: PlayState): string | null {
  const gone = approvalGone(f, play);
  const needs = gone ? gone.problem.split(". ")[0]! : publishWaits(f, play)?.problem.split(". Then ")[0];
  const first = publishFirst(f, play)?.why;
  return needs && first ? `${needs}. First: ${first}` : needs ?? first ?? null;
}

const PUBLISHES = "A gw retry before that publishes the play: gw then approves the request itself";
/** The same while something else stops Publish first: a retry only stops there again until that is put right. */
const PUBLISHES_LATER = "A gw retry only stops again until what stops it is put right. After that, with the request still open, it publishes the play: gw then approves the request itself";

/** What the person does about an earlier publish, and then says go: once nothing else is in the way of publishing. */
function settleFirst(play: PlayState, first: EarlierPublish): Next {
  const retry: Next = { action: "retry", command: `gw retry ${refString(play)}`, needsHuman: true, reason: "when a version is live, or once every such publish is recorded: it reads Clay first. Run before that, it publishes again" };
  if (first.record) return { action: "resolve_call", command: first.record, needsHuman: true, reason: `${first.why}. Only the user records that nothing went live, once they have looked; then gw retry publishes`, alternatives: [retry] };
  if (first.undecided) return { ...retry, reason: `${first.why}. Only the user can deny it. ${PUBLISHES}` };
  if (first.approvedLive) return { ...retry, reason: `${first.why}. ${RECORDS_IT}` };
  return { ...retry, reason: `${first.why}. Once the user has settled that, retry publishes what Gate B approved` };
}

/** Whether a run of the play is under way, so that there is nothing to say before it starts. */
const runsNow = (f: Factory, play: PlayState, run?: RunInspection): boolean => ["running", "ready"].includes(play.status) && (run ?? inspectRun(f, play)).state === "live";

/**
 * With an earlier publish open, no step at Publish goes on without the person, whatever stopped the play and also when it
 * is ready: starting it again is theirs to say, and any other step says what comes first.
 */
function personFirst(f: Factory, play: PlayState, n: Next, run?: RunInspection): Next {
  const first = earlierPublish(f, play);
  if (!first || runsNow(f, play, run)) return n;
  const alternatives = n.alternatives?.map((a) => ({ ...a, needsHuman: a.needsHuman || a.action !== "logs" }));
  if (["run", "open_tab", "wait", "retry"].includes(n.action) && !n.needsHuman) {
    const step = settleFirst(play, first);
    const why = play.status === "blocked" || play.status === "manual" ? cut((play.statusMessage ?? "").replace(/^Publish: /, "").split(/\. (?:First: |gw published nothing now)/)[0]!, 300) : "";
    // What the person owed is done, so that stop says nothing any more; another one still names what else is wrong.
    const also = why && !OWED_STOP.test(play.statusMessage ?? "") && !first.why.startsWith(why.slice(0, 60)) ? `. It stopped because ${why}` : "";
    return { ...step, reason: `${step.reason}${also}`, alternatives: [...(step.alternatives ?? []), ...(alternatives ?? []).filter((a) => a.command !== step.command)] };
  }
  const said = first.about.every((x) => n.reason.includes(x)) ? n.reason : `${n.reason}. First: ${first.why}`;
  // A plain retry approves the request: said beside each one, however the step came about.
  const warns = first.undecided && n.command === `gw retry ${refString(play)}` && !said.includes(PUBLISHES);
  const stopsAgain = warns && (approvalGone(f, play) || publishWaits(f, play));
  return { ...n, needsHuman: true, reason: warns ? `${said}. ${stopsAgain ? PUBLISHES_LATER : PUBLISHES}` : said, ...(alternatives ? { alternatives } : {}) };
}

/** What every view says first of a play at Publish with an earlier publish open, and that a retry publishes where it does. */
export function publishFirst(f: Factory, play: PlayState, run?: RunInspection): { why: string; undecided: boolean } | null {
  const first = earlierPublish(f, play);
  if (!first || !["blocked", "manual", "ready", "running"].includes(play.status) || runsNow(f, play, run)) return null;
  const stopsAgain = approvalGone(f, play) || publishWaits(f, play);
  return { why: stopsAgain ? first.why : settleFirst(play, first).reason, undecided: first.undecided };
}

/** Publish waits for something the person still owes: running it stops there again, and only Gate B takes a yes to publishing without it. */
function owedAtPublish(f: Factory, play: PlayState): Next | null {
  const owed = publishWaits(f, play);
  if (!owed) return null;
  // A version Clay shows live comes with the stop, and has to be dealt with first.
  const live = earlierPublish(f, play)?.why;
  const keys = owed.without?.keys ?? [];
  const around: Next[] = owed.without ? [{ action: "reopen", command: owed.without.command, needsHuman: true, reason: `only if the user says to publish without ${keys.join(" and ")}: it is built and checked again, and Gate B takes that yes with ${keys.map((k) => `--ack-todo ${k}`).join(" ")}` }] : [];
  const notNeeded = owed.notNeeded.map((command): Next => ({ action: "record_todo", command, needsHuman: true, reason: "only if the user says that no step needs the value, or that one holds it in another form; then gw retry publishes" }));
  const then: Next = owed.rebuild ? { action: "reopen", command: owed.rebuild, needsHuman: true, reason: "once every value is recorded: Build puts them in" } : { action: "retry", command: `gw retry ${refString(play)}`, needsHuman: Boolean(live), reason: `once it is recorded${live ? ", and what comes first is settled" : ""}: this publishes` };
  return { action: owed.record ? "record_todo" : "reopen", command: owed.record ?? owed.rebuild, needsHuman: true, reason: `${owed.problem.split(/\. Then |\. Run gw /)[0]}${live ? `. First: ${live}` : ""}`, review: existing(f, play, ["prereqs.json"]), alternatives: [...(owed.record ? [then] : []), ...notNeeded, ...around] };
}

function stepFor(f: Factory, play: PlayState, run?: RunInspection): Next {
  const ref = refString(play);
  const title = stageDef(play.stage).title;
  const herdr = f.config.runner === "herdr";
  const msg = play.statusMessage ?? "";

  const noPathNode = assertionsWithoutPathNode(f, play);
  if (noPathNode) {
    return {
      action: "reopen",
      command: `gw reopen ${ref} --gate A --comment "<why>"`,
      needsHuman: true,
      reason: `the contract names no pathNode for ${noPathNode.join(", ")} (a play specced before v0.10.0), so Verify can't pass it and nothing runs: the user reopens Gate A to rerun Spec, Plan and Gate A, then approves again`,
      review: existing(f, play, ["contract.json"]),
    };
  }

  // A kill between a decision's record and the play's move left it half-way (pick-up.ts).
  const pick = pickUpStep(f, play, run);
  if (pick) return pick;
  // A list in the plan stops the play before each stage, so a retry would stop in the same place.
  const listed = play.status === "blocked" || play.status === "manual" ? listedAfterGateA(f, play) : null;
  if (listed) {
    return {
      action: "reopen",
      command: listed.command,
      needsHuman: true,
      reason: "the plan compares with a list under an operator Clay's help doesn't give one, so whom it leaves out isn't known and no stage runs: the user reopens Gate A so Plan writes one condition per value, then approves again",
      review: existing(f, play, ["prereqs.json", "plan.md"]),
    };
  }

  // A golive.md planned as notes (before v0.15.0) stops the play before any stage runs; only a new plan fixes it.
  if ((play.status === "blocked" || play.status === "manual") && goLiveNeedsReplan(f, play)) {
    return {
      action: "reopen",
      command: `gw reopen ${ref} --gate A --comment "rewrite golive.md as edits"`,
      needsHuman: true,
      reason: "golive.md isn't a list of edits Publish can apply (a play planned before v0.15.0 wrote it as notes), so no stage runs: the user reopens Gate A so Plan rewrites golive.md as edits, then approves again",
      review: existing(f, play, ["golive.md"]),
    };
  }

  // Publish refused a draft whose writes the run mode keeps off for good: a retry would only be refused again.
  const planAgain = play.status === "blocked" && play.stage === "publish" ? neverOnCommand(play) : null;
  if (planAgain) {
    return { action: "reopen", command: planAgain, needsHuman: true, reason: "a step that writes or sends would stay off after go-live, so gw didn't publish it: the user reopens Gate A so Plan fixes golive.md, then approves again", review: existing(f, play, ["golive.md", "plan.md"]) };
  }

  // No Build can finish on this plan, and going back by itself was already tried: the one command that settles it.
  const newPlan = play.status === "manual" && play.stage === "build" ? newPlanCommand(refString(play), play.attempts.at(-1)?.errors ?? []) : null;
  if (newPlan) {
    return { action: "reopen", command: newPlan, needsHuman: true, reason: `${msg} The user reopens Gate A so Plan writes it, then approves again`, review: existing(f, play, ["golive.md", "plan.md"]) };
  }

  // The setup uses what a person said isn't the play's: a retry would stop in the same place.
  const rename = play.status === "blocked" && msg.includes(SETUP_USES_IT) ? /gw reopen \S+ --gate A --comment "[^"]+"/.exec(msg)?.[0] : undefined;
  if (rename) {
    return { action: "reopen", command: rename, needsHuman: true, reason: `${cut(msg.split(`. ${SETUP_USES_IT}`)[0]!, 300)}: the user reopens Gate A so Plan gives it another name, then approves again`, review: existing(f, play, ["prereqs.json", "plan.md"]) };
  }

  const waiting = waitStep(f, play);
  if (waiting) return waiting;
  switch (play.status) {
    case "ready": {
      const r = run ?? inspectRun(f, play);
      if (r.state === "live") return { action: "wait", command: `gw wait ${ref}`, needsHuman: false, reason: r.reason };
      const gone = approvalGone(f, play);
      if (gone && (gone.edited || gone.command.startsWith("gw reopen"))) return goneStep(f, play, gone);
      const owes = owedAtPublish(f, play);
      if (owes) return owes.action === "record_todo" ? { ...owes, alternatives: owes.alternatives!.map((a) => (a.action === "retry" ? { ...a, action: "run", command: `gw run ${ref} --detach` } : a)) } : owes;
      if (herdr && pausedDriver(f, play, { ps: false })) return { action: "open_tab", command: `gw herdr open ${ref}`, needsHuman: false, reason: `${WINDOW_PAUSED}, so nothing runs it: fg in that window goes on, or this does in a new tab` };
      if (herdr && !driverOf(f, play, { ps: false })) return { action: "open_tab", command: `gw herdr open ${ref}`, needsHuman: false, reason: "it hasn't started yet: nothing is running it; this starts it" };
      if (herdr) return { action: "open_tab", command: `gw herdr open ${ref}`, needsHuman: false, reason: "its Herdr tab runs it; reopen the tab if it's closed" };
      const interrupted = /^Interrupted:/.test(msg) ? "its last run was interrupted; " : "";
      return { action: "run", command: `gw run ${ref} --detach`, needsHuman: false, reason: `${interrupted}ready to run; stages take minutes, so detach and wait` };
    }
    case "running": {
      const r = run ?? inspectRun(f, play);
      if (diedLongAgo(play, r)) return { action: "retry", command: `gw retry ${ref}`, needsHuman: true, reason: longDead(play, r) };
      if (r.state === "stale") {
        return { action: "retry", command: `gw retry ${ref}`, needsHuman: false, reason: `the gw process running ${title} is gone (${r.reason}); retry recovers it` };
      }
      if (play.attention) {
        return { action: "attend", command: herdr ? `gw herdr open ${ref}` : null, needsHuman: true, reason: `${title}'s agent needs the user: ${cut(play.attention)}` };
      }
      const open = openAttempt(play);
      const since = open?.startedAt ?? r.lease?.startedAt ?? "?";
      const who = r.lease ? ` (${holderName(r.lease)}${unsure(r.lease)})` : "";
      return { action: "wait", command: `gw wait ${ref}`, needsHuman: false, reason: `running ${title} since ${since}${who}` };
    }
    case "waiting_human": {
      if (isHeld(play)) return heldStep(f, play);
      if (play.stage === "plan") {
        const names = planListsMissing(f, play).missing;
        const name = names[0] ?? "<name>";
        return {
          action: "supply_list",
          command: `gw client suppression ${play.client} ${name} --csv <file>`,
          needsHuman: true,
          reason: `the plan needs suppression lists${names.length ? ` (${names.join(", ")})` : ""}; ask the user for each CSV, then have them run the command in their own terminal and confirm it (the prompt, not --yes; an agent never confirms); saving the last one moves the play to Gate A`,
        };
      }
      const asked = play.stage === "clarify" ? loadQuestions(f, play) : null;
      if (asked && !openQuestions(asked).length) {
        return { action: "run", command: `gw run ${ref} --detach`, needsHuman: false, reason: "every question is answered; Clarify follows up on them or Research starts; stages take minutes, so detach and wait" };
      }
      return {
        action: "answer",
        command: `gw questions ${ref}`,
        needsHuman: true,
        reason: expectFlag(f, play) ? `the user answers these; record their words with gw answer ${ref} Qn --expect <print> "…" (- accepts a default they chose)` : `the user answers these; record their words with gw answer ${ref} Qn "…" (- accepts a default they chose)`,
      };
    }
    case "gate": {
      const gate = stageDef(play.stage).gate ?? (play.stage === "gate_b" ? "B" : "A");
      const reject: Next = {
        action: "reject_gate",
        command: `gw reject ${ref} --gate ${gate} --comment "<their words>"`,
        needsHuman: true,
        reason:
          play.deliverable === "workflow"
            ? gate === "A"
              ? "the user wants changes: back to Plan by default; --to decompose when the reading of the idea is wrong (deliverable or destination), --to research for a changed fact or answer, --to spec for a changed spec or contract"
              : "back to Build by default; use --to plan for a replan or --to verify for fresh tests (--rows names test rows to re-run)"
            : gate === "A"
              ? "the user wants changes: back to Spec by default; --to decompose when the reading of the idea is wrong"
              : "the user wants changes: back to Build",
      };
      // A gate its approval would refuse on the artifacts alone (often a play planned under an older gw, whose
      // checks have since tightened): lead with the replan, before the person spends a review on it (ORCHID-565).
      const replan = gateReplan(f, play);
      const notOwn = gate === "B" && !replan ? readSnapshot(f, play).problem : undefined;
      if (notOwn) {
        return {
          action: "reject_gate",
          command: recordAgain(f, play).command,
          needsHuman: true,
          reason: `Gate B can't be approved: ${notOwn}. Rejecting sends the play back to Build, which records its own draft again`,
          review: gateReviewFiles(f, play, "B"),
        };
      }
      if (replan) {
        const shown = replan.checks.slice(0, 3).map((c) => cut(c, 200)).join("; ");
        const more = replan.checks.length > 3 ? ` (and ${replan.checks.length - 3} more: gw show ${ref})` : "";
        return {
          action: "reject_gate",
          command: replan.command,
          needsHuman: true,
          replan: true,
          reason: replan.undo
            ? `Gate ${replan.gate} can't be approved: ${cut(replan.checks.join("; "), 500).replace(/[.\s]+$/, "")}. The user restores it, and then Gate ${replan.gate} can be approved; only if they can't is the play planned again with this, and then they approve both gates again`
            : `${replanSummary(replan)}: Gate ${replan.gate} can't be approved, because it fails today's checks: ${shown}${more}. ${replanByReject(play, replan) ? "Rejecting" : "This"} sends it back to ${stageDef(replan.to).title} to write it again under this gw; tell the user before they review it, and pass any rulings they've already given in --comment`,
          review: gateReviewFiles(f, play, replan.gate),
        };
      }
      // A list the draft holds was saved again: approving is refused, and Verify runs nothing, until Build has put the new one in.
      const old = gate === "B" ? suppressionListDrift(f, play, readSnapshot(f, play).snap?.suppressionHashes) : [];
      // A value only the person can give comes before that, since Build needs it too, and before an audit that would only go back to Verify.
      const valueFirst = old.length > 0 && !!gateBNeeds(f, play)?.value;
      const audit = gate === "B" && !valueFirst ? auditProblem(f, play) : null;
      const auditStep = (x: NonNullable<typeof audit>): Next => ({ action: "reject_gate", command: x.command, needsHuman: true, reason: `Gate B can't be approved: ${x.why}. The user sends it back to ${play.deliverable !== "workflow" ? "Build, and Verify runs" : x.to === "build" ? "Build, and Verify and Audit run" : "Verify, and Audit runs"} again after it`, review: gateReviewFiles(f, play, "B") });
      if (old.length && !valueFirst) {
        // One way back to Build settles the audit too. What goes back furthest is said first.
        const list = `the saved opt-out list${old.length === 1 ? "" : "s"} ${old.join(", ")} changed after Build, and the draft still holds ${old.length === 1 ? "the earlier one" : "the earlier ones"}`;
        const lost = audit?.to === "build";
        return {
          action: "reject_gate",
          command: rebuildCommand(f, play, "human", `rebuild with updated ${old.join(", ")} suppression list${lost ? ", and record the build again" : ""}`),
          needsHuman: true,
          reason: `Gate B can't be approved: ${(!audit ? [list] : lost ? [audit.why, list] : [list, audit.why]).join(". Also, ")}. Rejecting has Build put the updated list in${lost ? " and record the build again" : ""}, and Verify${play.deliverable === "workflow" ? " and Audit" : ""} run again on that draft`,
          review: gateReviewFiles(f, play, "B"),
        };
      }
      if (play.deliverable !== "workflow") {
        if (audit) return auditStep(audit);
        const fn = buildsFunction(play.deliverable);
        const list = fn && gate === "A" ? gateAList(f, play) : null;
        const asks = (list?.asks ?? []).flatMap((a) => a.decision?.name ?? []);
        return {
          action: asks.length ? "rule" : "approve_gate",
          command: fn && gate === "B" ? gateBWays(f, play).approve : `gw approve ${ref} --gate ${gate}${asks.length ? ' --comment "<the user\'s rulings>"' : ""}`,
          needsHuman: true,
          reason: `${asks.length ? `Gate A needs the user's rulings on its open decisions (${asks.join(", ")}): show them, then pass their words. ` : ""}${msg}` || `Review the ${play.deliverable.replace(/_/g, " ")} before approving Gate ${gate}${acceptsNote(list)}`,
          review: gateReviewFiles(f, play, gate),
          alternatives: [reject],
          ...(list ? { gate: list } : {}),
        };
      }
      if (gate === "A") {
        const pending = pendingRulings(f, play);
        const list = gateAList(f, play);
        const accepts = acceptsNote(list);
        const assumed = assumedAnswers(loadQuestions(f, play)).length;
        const assumedNote = assumed ? `, and the ${assumed} answer${assumed === 1 ? "" : "s"} Clarify assumed (gw show ${ref}); to change one: gw reject ${ref} --gate A --to research --comment "Qn: <their answer>"${expectFlag(f, play)}` : "";
        // A table use is the person's call, use by use: the command carries a placeholder, never the planner's own list.
        const tables = (loadPrereqs(playDir(f, play))?.existingTables ?? []).filter((u) => !keptTables(f, play).includes(u));
        const tableFlags = tables.map((_, i) => ` --allow-table "<use ${i + 1}, only if the user approved it>"`).join("");
        const tableNote = tables.length ? `; the plan asks to use ${tables.map((u) => `${u} (${u.startsWith("source:") ? "reads its rows" : "a CSV they import by hand"})`).join(", ")}: ask the user about each exact use, and put only the ones they approve in --allow-table` : "";
        // A to-do Build needs is the person's to acknowledge, one by one: placeholders, never the keys filled in for them.
        const todos = pendingBuildTodos(f, play).filter((x, _, all) => !keptTodos(play, all).includes(x.key));
        const todoFlags = todos.map((_, i) => ` --ack-todo "<to-do ${i + 1}, once the user has seen it>"`).join("");
        const todoNote = todos.length ? `; Build needs ${todos.map((x) => `${x.key} (${cut(x.what, 120)})`).join(", ")}, which only the user can do: show them, and put each in --ack-todo only once they've seen it (Build stops on it until it's done)` : "";
        // The same for new fields that duplicate the client's, and for a saved audience approving would change.
        const maps = list.asks.filter((a) => a.kind === "field_map");
        const changed = list.asks.filter((a) => a.kind === "audience");
        const without = list.asks.filter((a) => a.kind === "list");
        const otherFlags = `${maps.length ? ' --waive-field-map "<the token, only if the user approved it>"' : ""}${changed.map((_, i) => ` --update-audience "<audience ${i + 1}, only if the user approved it>"`).join("")}${without.map((_, i) => ` --without-list "<list ${i + 1}, only if the user says that it doesn't apply>"`).join("")}`;
        const listNote = without.map((a) => `; ${a.text}: put ${a.flag!.value} in ${a.flag!.name} only if the user says that it doesn't apply, else reject so that the plan applies it`).join("");
        const otherNote = [...maps, ...changed].map((a) => `; ${a.text}: put ${a.flag!.value} in ${a.flag!.name} only if the user approves it`).join("") + listNote;
        const flags = `${tableFlags}${todoFlags}${otherFlags}`;
        const notes = `${accepts}${tableNote}${todoNote}${otherNote}`;
        const review = gateReviewFiles(f, play, "A");
        const replanned = play.replanned?.unseen ? `${play.replanned.why} ` : "";
        // Approval re-reads the live counts and refuses a plan that reuses an audience Clay doesn't have, whatever
        // the waivers or rulings: lead with the replan instead of a command that can only be refused.
        const missing = missingAudiences(loadCutCounts(playDir(f, play)));
        if (missing.length) {
          return {
            action: "reject_gate",
            command: reject.command,
            needsHuman: true,
            reason: `plan.md reuses ${missing.map((c) => c.name).join(", ")}, which Clay doesn't have in this workspace, so approving is refused: ask the user which saved audience to use instead and reject with their words so Plan replans (if they restore it in Clay instead, approving re-reads the counts)`,
            review,
          };
        }
        // A signal made for another config is the person's to settle first: approving is refused until then.
        for (const s of loadPrereqs(playDir(f, play))?.signals ?? []) {
          const now = signalNow(f, play, s);
          if (now.state !== "changed" && now.state !== "unknown") continue;
          const { keep, replace } = settleSignal(play, s.key, now);
          if (!now.id && !now.trigger) {
            return {
              action: "record_todo", command: recreateCommand(play, s.key), needsHuman: true, review,
              reason: `${s.key} is recorded done without a signal id: ask the user whether they have that signal in Clay. If not, this clears the record, and approving creates it paused`,
              alternatives: [{ action: "record_todo", command: keep, needsHuman: true, reason: "if they have one: name it for this plan" }, reject],
            };
          }
          return {
            action: "record_todo",
            command: keep,
            needsHuman: true,
            reason: `${s.key} already has a signal in Clay (${now.id ?? now.trigger ?? "no id recorded"}) ${now.state === "unknown" ? "and nothing on file says which config it was made with" : "made for another config"}: show the user both (gw show), and run this only if they keep the old one for this plan. To have the new one created instead, they delete the old one (${replace}) and approve`,
            review,
            alternatives: [{ action: "approve_gate", command: `gw approve ${ref} --gate A${flags}`, needsHuman: true, reason: "once the old signal is deleted" }, reject],
          };
        }
        const inSpec = pending.needsRuling ? [] : openDecisions(f, play, pending).filter((d) => isNumberName(d.name));
        if (hasPendingRulings(pending) || inSpec.length) {
          const what = [inSpec.length ? `the spec's open decisions (${inSpec.map((d) => d.name).join(", ")})` : "", pending.needsRuling ? `the planner's questions (${NEEDS_RULING})` : "", pending.blocked.length ? `blocked requirements (${pending.blocked.map((b) => b.key).join(", ")})` : "", pending.unreadable ? "an unreadable requirements.json, which can hide blocked requirements" : "", pending.emptyCuts?.length ? `audience cuts with no records (${pending.emptyCuts.map((c) => c.name).join(", ")})` : ""].filter(Boolean).join(" and ");
          return {
            action: "rule",
            command: `gw approve ${ref} --gate A${flags} --comment "<the user's rulings>"`,
            needsHuman: true,
            reason: `Gate A needs the user's rulings on ${what}: show them, then pass their words${notes}`,
            review,
            gate: list,
            alternatives: [{ action: "reject_gate", command: `gw reject ${ref} --gate A --comment "<the user's rulings>"`, needsHuman: true, reason: "replan with the rulings, then review the replan at Gate A" }],
          };
        }
        return {
          action: "approve_gate",
          command: `gw approve ${ref} --gate A${flags}`,
          needsHuman: true,
          reason: `${replanned}Gate A is the user's decision: show them ${review.join(", ")}, the cost and what approving creates (gw show)${assumedNote}${notes}`,
          review,
          gate: list,
          alternatives: [reject],
        };
      }
      // First: what Verify and Audit work on is gone, so sending it back to them gets nowhere.
      if (audit?.to === "build") return auditStep(audit);
      if (play.unruled?.length) {
        // A gw accept --fix left these for a person, and Gate B refuses approval until they're ruled on.
        const ids = play.unruled.map((u) => `${u.stage === "verify" ? "Verify" : "Audit"} ${u.finding}`).join(", ");
        return {
          action: "reject_gate",
          command: `gw reject ${ref} --gate B${play.deliverable === "workflow" ? " --to verify" : ""} --comment "<why>"`,
          needsHuman: true,
          reason: `${ids} ${play.unruled.length === 1 ? "has" : "have"} no ruling, so Gate B can't be approved: rejecting runs Verify and Audit again, and they stop for the user's ruling`,
          review: gateReviewFiles(f, play, "B"),
        };
      }
      if (audit) return auditStep(audit);
      if (!verifiedReport(f, play)) {
        return {
          action: "reject_gate",
          command: `gw reject ${ref} --gate B --to verify --comment "<why>"`,
          needsHuman: true,
          reason: "the verified report is missing, changed, or predates the engine's evidence checks, so Gate B can't be approved: the user sends it back to Verify for a fresh run",
          review: gateReviewFiles(f, play, "B"),
        };
      }
      const { approve, ways } = gateBWays(f, play);
      const review = gateReviewFiles(f, play, "B");
      const opening = confirmedOpening(f, play).join(" ");
      const live = recordedLiveSiblings(f, play);
      const noStd = gateBStandards(f, play).requiresAck;
      const owed = play.deliverable === "workflow" ? owedTodos(f, play).filter((x) => x.holds) : [];
      // Approving is refused on these, so the way on is the value, and the Build that puts it in.
      const needs = gateBNeeds(f, play);
      if (needs?.value) {
        const lacks = draftLacks(f, play);
        const missing = owed.find((x) => x.needsValue);
        return {
          action: missing ? "record_todo" : "reject_gate", command: needs.command, needsHuman: true, review,
          reason: missing
            ? `Gate B can't be approved yet: ${missing.key} (${missing.what}) is a value only the user can give. Once it is recorded, Build puts it in${lacks.length ? `, with ${lacks.map((x) => x.name).join(", ")}` : ""}, and Verify tests that draft`
            : `${missingWords(lacks, "draft").join("; ")}. Gate B can't be approved on this draft: with the user's OK, Build puts ${lacks.length === 1 ? "it" : "them"} in and Verify tests that draft${owed.length ? `. ${owed.map((x) => x.key).join(", ")} ${owed.length === 1 ? "is" : "are"} still open too` : ""}`,
          alternatives: [
            ...lacks.flatMap((x): Next[] => (x.notNeeded ? [{ action: "record_todo", command: x.notNeeded, needsHuman: true, reason: `only if the user says that ${notNeededWhen(x)}` }] : [])), reject,
          ],
        };
      }
      const settled = [...settledIds(f, play)];
      const results = exportCommands(f, play);
      // The line may quote Clay, so it is written escaped, and next-words.ts reads it back for a person.
      const escaped = JSON.stringify(opening).slice(1, -1);
      const openingNote = opening ? `tell the user this before anything else, word for word: "${escaped}" Then ` : "";
      const owedNote = owed.length ? `tell the user what still needs them, because nothing publishes without ${owed.length === 1 ? "it" : "them"}: ${owed.map((x) => `${x.key} (${x.what}; until then, ${x.without}${x.brings === "unsaid" ? "; the plan doesn't say whether it brings a value back, so ask them: --value '<their answer>' if it does, --no-value if not" : x.brings === "secret" ? `; ${SECRET_PLACE}` : ""}): ${x.command}`).join("; ")}. ` : "";
      const underNote = settled.length ? `; tell them ${settled.join(", ")} didn't stop the play because an earlier ruling of theirs covers ${settled.length === 1 ? "it" : "them"} (gw show has each with that ruling), and ask whether it still holds` : "";
      return {
        action: "approve_gate",
        command: ways.length ? null : approve,
        needsHuman: true,
        reason: `${openingNote}${owedNote}Gate B is the user's decision (approving publishes snapshot ${snapshotId(f, play)}): show them the engine's verdicts (gw show: verification.json, contract.json, audit.json), every assertion that isn't confirmed on real records included${underNote}${noStd ? "; no client standards apply to this workflow, so publishing requires the user's explicit --ack-no-standards acknowledgement" : ""}${live.length ? `; also tell them ${live.map((s) => `${s.id} "${s.name}"`).join(", ")} stays published next to the new workflow (Greenware can't unpublish): they unpublish in Clay first, or keep it, which --ack-live records (never on their behalf)` : ""}${ways.length ? ". There are two ways on, and which one is the user's choice: gw recommends neither" : ""}`,
        review,
        ...(results.length ? { results } : {}),
        alternatives: [...ways.map((w) => ({ action: "approve_gate" as const, command: w.command, needsHuman: true, reason: w.leads })), reject],
      };
    }
    case "manual":
    case "blocked": {
      // Before anything else the stop says: what the engine ignores also keeps its own commands from working.
      const gone = approvalGone(f, play);
      if (gone?.edited) return goneStep(f, play, gone);
      if (SIGNATURE.test(msg)) return editedStep(play, msg, /approvals\/B\.json|snapshot\.json/.test(msg) ? "B" : "A");
      // A ruling or a plain retry would only be refused, or stop here again.
      const again = auditAgain(f, play);
      if (again) return { action: "retry", command: again.command, needsHuman: true, reason: again.why, review: existing(f, play, ["audit.md", "verification.md"]) };
      // Said by staleGateB: Publish never goes by such a file, so a retry stops here again.
      if (gone?.gate === "B" && gone.problem.startsWith(STALE_GATE_B)) return goneStep(f, play, gone);
      if (play.status === "manual" && play.attempts.at(-1)?.outcome !== "flawed" && (play.stage === "verify" || play.stage === "audit") && !(play.stage === "verify" && play.gateFeedback && !play.verifiedReportHash) && (!buildsFunction(play.deliverable) || play.attempts.at(-1)?.outcome === "success")) {
        const stops = stoppedOn(f, play);
        const ids = stops.map((x) => x.id);
        const needPlan = stops.filter((x) => x.needsPlan).map((x) => x.id);
        const fixable = (() => {
          try {
            return fixableFindings(f, play);
          } catch {
            return [];
          }
        })();
        const fixableIds = (() => {
          try {
            // An id that also names a needs-a-human finding (a Verify assertion left unruled) would rule on it: not offered here.
            return buildFixableFindings(f, play).map((x) => x.id).filter((id) => !ids.includes(id));
          } catch {
            return [];
          }
        })();
        const reopen: Next = { action: "reopen", command: `gw reopen ${ref} --gate A --comment "<their ruling>"`, needsHuman: true, reason: "revise the contract with their ruling" };
        if (noBuildLoopLeft(f, play) && fixable.length) {
          // Every build loop is spent and Build could still fix these: accepting them is refused, and a fresh budget is the user's call.
          return {
            action: "retry",
            command: `gw retry ${ref} --from build`,
            needsHuman: true,
            reason: `${title} used all ${f.config.maxBuildLoops} build loops and still fails (${cut(fixable.join("; "), 200)}); accepting can't wave those through. The user decides whether to give Build a fresh loop budget${ids.length ? `; the needs-a-human findings (${ids.join(", ")}) get ruled on if Verify stops on them again` : ""}`,
            review: existing(f, play, play.stage === "verify" ? ["verification.md"] : ["audit.md", "verification.md"]),
            alternatives: [reopen],
          };
        }
        // Build has nothing to fix for a finding that only another plan settles.
        const fix: Next[] = ids.length > needPlan.length && !noBuildLoopLeft(f, play)
          ? [
              {
                action: "fix_findings",
                command: `gw accept ${ref} --fix all --comment "<their ruling>"`,
                needsHuman: true,
                reason: `the user rules that every needs-a-human finding must be fixed: Build gets them with the ruling (--fix ${ids.join(",")} names some; a needs-a-human finding it doesn't name stays unruled, and ${title} stops on it again after Build)`,
              },
              // Only the Build-fixable failures, ruling on nothing a person must decide (#160).
              ...(fixableIds.length
                ? [{
                    action: "fix_findings" as const,
                    command: `gw accept ${ref} --fix ${fixableIds.join(",")} --comment "<their ruling>"`,
                    needsHuman: true,
                    reason: `send only the Build-fixable failures (${fixableIds.join(", ")}) back to Build: the needs-a-human findings (${ids.join(", ")}) stay unruled, and ${title} stops on them again after Build`,
                  }]
                : []),
            ]
          : [];
        if (needPlan.length) {
          return {
            action: "accept_or_reopen",
            command: `gw reopen ${ref} --gate A --comment "<their words: what the plan should use instead>"`,
            needsHuman: true,
            reason: `${title} says that only another plan settles ${needPlan.join(", ")} (${cut(msg, 200)}): the user reopens Gate A so Plan changes it, then approves again`,
            review: existing(f, play, ["verification.md"]),
            alternatives: [
              ...fix,
              { action: "accept_or_reopen", command: `gw accept ${ref} --comment "<their words>"`, needsHuman: true, reason: `go on with the draft as it is: it accepts every needs-a-human finding (${ids.join(", ")})` },
            ],
          };
        }
        return {
          action: "accept_or_reopen",
          command: `gw accept ${ref} --comment "<their words>"`,
          needsHuman: true,
          reason: `${title} stopped for the user (${cut(msg, 200)}); accepting is their call${ids.length ? `, and it accepts every needs-a-human finding (${ids.join(", ")})` : ""}${fixableIds.length ? `, while the Build-fixable ones (${fixableIds.join(", ")}) go back to Build either way` : ""}`,
          review: existing(f, play, play.stage === "verify" ? ["verification.md"] : ["audit.md", "verification.md"]),
          alternatives: [
            ...fix,
            reopen,
            // A plain retry at a stop that waits for a ruling is refused: it would re-roll the stage and drop the stop.
            ...(ids.length ? [] : [{ action: "retry" as const, command: `gw retry ${ref}`, needsHuman: false, reason: "after a fix" }]),
          ],
        };
      }
      if (play.status === "manual" && play.stage === "decompose" && /not a workflow/.test(msg)) {
        return { action: "reword", command: `gw idea ${play.client} "<new ask>"`, needsHuman: true, reason: `${cut(msg, 200)}; ask the user to reword it as a workflow` };
      }
      if (play.status === "blocked" && /Gate A approval is missing or .*changed|; review and approve Gate A again/.test(msg)) {
        // gw reopen refuses a published play, so its files go back to what was approved.
        if (publishSent(f, play) === "published") {
          return {
            action: "retry",
            command: `gw retry ${ref}`,
            needsHuman: true,
            reason: `the play is already published, but its spec, contract or plan (${GATE_A_FILES.join(", ")}, prereqs.json) is no longer what Gate A approved, or can't be read: ${hasApprovedCopy(playDir(f, play)) ? "retrying puts back the copy kept when Gate A was approved; if it stops here again, restore the changed file from git or a backup first" : "restore the changed file from git, then retry"}`,
          };
        }
        return {
          action: "approve_gate",
          command: `gw reopen ${ref} --gate A --comment "<the user's ruling>"`,
          needsHuman: true,
          reason: "Gate A's approval is missing or no longer matches spec, contract and plan: the user reviews them again; reopening replans and stops at Gate A",
          review: existing(f, play, GATE_A_FILES),
        };
      }
      if (play.status === "blocked" && setupLost(msg)) {
        return {
          action: "retry",
          command: `gw retry ${ref}`,
          needsHuman: true,
          reason: `setup.json, Gate A's record of what this play has in Clay, is damaged, so nothing is approved or created until it is back: restore the file from git, then retry. ${SETUP_WITHOUT_COPY}`,
        };
      }
      // A changed Gate A cut is a person's to restore: Build may not change its filter, so reopening Gate B would loop.
      if (play.status === "blocked" && play.stage === "publish" && /a Gate A cut changed in Clay after Gate B/.test(msg)) {
        return {
          action: "retry",
          command: `gw retry ${ref}`,
          needsHuman: true,
          reason: `a Gate A cut's filter changed in Clay (${cut(msg, 200)}); no stage may change it back, so the user restores it with the gw clay command in that message (or reopens Gate A for a new cut), then retries Publish`,
          review: existing(f, play, GATE_B_FILES),
        };
      }
      if (play.status === "blocked" && play.stage === "publish" && /changed after (Gate B|Build)|no longer matches the cut|predates the draft freeze|gw published nothing now(?:: |; inspect the draft in Clay, then )gw reopen /.test(msg)) {
        return {
          action: "reopen",
          command: `gw reopen ${ref} --gate B --comment "<what to re-check>"`,
          needsHuman: true,
          reason: `the draft no longer matches what was reviewed (${cut(msg, 600)}); a retry repeats the same failure, so the user reopens Gate B: Build restores or re-records it, Verify and Audit run again, and they approve again`,
          review: existing(f, play, GATE_B_FILES),
        };
      }
      if (gone && OWED_STOP.test(msg)) return goneStep(f, play, gone);
      const owes = owedAtPublish(f, play);
      // What Clay shows live, or shows deleted, comes before a value: that one is asked for once this is settled.
      if (owes && !wayOnStep(f, play, msg)) return owes;
      if (play.stage === "publish" && OWED_STOP.test(msg)) {
        return { action: "retry", command: `gw retry ${ref}`, needsHuman: false, reason: "what Publish waited for is recorded: this publishes what Gate B approved" };
      }
      const notApproved = play.status === "blocked" ? /approvals\/([AB])\.json is empty, cut short or not JSON/.exec(msg)?.[1] : undefined;
      if (notApproved) {
        return {
          action: "reopen",
          command: `gw reopen ${ref} --gate ${notApproved} --comment "approve again, approvals/${notApproved}.json was damaged"`,
          needsHuman: true,
          reason: `approvals/${notApproved}.json is cut short, so Gate ${notApproved} counts as not approved: reopening it leads back to its review, to approve again; or restore the file from git, then retry`,
          review: existing(f, play, notApproved === "A" ? GATE_A_FILES : GATE_B_FILES),
          alternatives: [{ action: "retry", command: `gw retry ${ref}`, needsHuman: true, reason: "after the file is restored from git" }],
        };
      }
      if (play.status === "blocked" && (msg.includes(NO_SNAPSHOT) || /so it isn't used\. Build records it again: gw retry /.test(msg))) {
        return { action: "retry", command: `gw retry ${ref} --from build`, needsHuman: false, reason: "snapshot.json, Build's signed record of the draft, is missing, cut short or changed, so nothing can be tested against it: Build records it again, then Verify and Audit run" };
      }
      // The Gate B approval is gone (a stop of a play v0.20.1 left half-way ended it): a retry finds it ended again.
      if (play.status === "blocked" && play.stage === "publish" && loadApproval(f, play, "B")?.decision === "rejected") {
        return { action: "reopen", command: `gw reopen ${ref} --gate B --comment "<what to re-check>"`, needsHuman: true, reason: "no Gate B approval stands for this play, so nothing publishes and a retry stops here again: the user reopens Gate B, and Build, Verify and Audit lead back to it", review: existing(f, play, GATE_B_FILES) };
      }
      // Another machine's publish lock (overlap.ts): the person needs the whole path to delete it.
      const lock = play.status === "blocked" && play.stage === "publish" ? /has been publishing since .*, delete (\S+\.lock), then gw retry/.exec(msg)?.[1] : undefined;
      if (lock) {
        return { action: "retry", command: `gw retry ${ref}`, needsHuman: true, reason: `another machine was publishing for ${play.client} and stopped answering: once the user knows it no longer runs, they delete ${lock}, then retry publishes`, alternatives: [{ action: "logs", command: `gw logs ${ref} --json`, needsHuman: false, reason: "the stage's events" }] };
      }
      // The stop says the command that reopens it, with why (driftError): that one, whole. A retry repeats the same stop.
      const says = play.status === "blocked" && play.stage === "publish" ? /^Publish: the reviewed draft can't go live as it is\..*?(gw reopen \S+ --gate B --comment "[^"]*")/.exec(msg)?.[1] : null;
      if (says) {
        return { action: "reopen", command: says, needsHuman: true, reason: msg.replace(/^Publish: /, "").replace(`: ${says}`, ""), review: existing(f, play, GATE_B_FILES) };
      }
      // An older gw stopped at a conversion without an answer and asked for a new approval; gw retry looks for the function now.
      const looks = buildsFunction(play.deliverable) && conversionOnRecord(f, play);
      const unconfirmed = play.status === "blocked" && play.stage === "publish" && !looks ? unconfirmedGate(msg) : null;
      if (unconfirmed) {
        return {
          action: "reopen",
          command: `gw reopen ${ref} --gate ${unconfirmed} --comment "<what Clay shows>"`,
          needsHuman: true,
          reason: `Clay may have accepted the submission, so a retry never resends it: check Clay for it, and if it isn't there the user reopens Gate ${unconfirmed} and re-approves to send it once more`,
          alternatives: [{ action: "logs", command: `gw logs ${ref} --json`, needsHuman: false, reason: "the stage's events" }],
        };
      }
      // A request gw didn't approve is the person's to deny in Clay: a retry before that says the same again.
      if (play.status === "blocked" && play.stage === "publish" && /, and gw didn't approve it\. Deny /.test(msg)) {
        return { action: "retry", command: `gw retry ${ref}`, needsHuman: true, reason: cut(msg.replace(/^Publish: /, ""), 600), review: existing(f, play, GATE_B_FILES) };
      }
      if (play.status === "blocked" && play.deliverable === "one_off_search" && play.stage === "publish") {
        const said = (play.statusMessage ?? "").replace(/^Publish: /, "");
        const logs: Next = { action: "logs", command: `gw logs ${ref} --json`, needsHuman: false, reason: "the stage's events" };
        // A new play pages from the first record, which costs the quota again: the user's call.
        if (said.startsWith(SEARCH_ENDED)) return { action: "new_play", command: ideaCommandLine(play.client, play.idea), needsHuman: true, reason: oneLine(said), alternatives: [logs] };
        if (said.includes(PERSON_LOOKS)) return { action: "retry", command: `gw retry ${ref}`, needsHuman: true, reason: `${oneLine(said)}. After those steps gw retry goes on with the search's next page`, alternatives: [logs] };
        if (/gw retry (goes on|starts|runs)/.test(said)) return { action: "retry", command: `gw retry ${ref}`, needsHuman: true, reason: oneLine(said), alternatives: [logs] };
      }
      if (play.status === "blocked" && play.stage === "build" && msg.startsWith(BUILD_BLOCKED)) {
        // Build stopped on a to-do only a person can do: retrying before it's done only stops again.
        const what = cut(msg.split(" · ").filter((x) => !x.startsWith("once it's done")).map((x) => x.replace(/\.$/, "")).join("; "), 300);
        const retry: Next = { action: "retry", command: `gw retry ${ref}`, needsHuman: true, reason: `${what}. Only the user can do this: once they have, retry runs Build again`, review: existing(f, play, ["build.md", "prereqs.json"]) };
        // A stop on a listed to-do that isn't recorded yet: the user records it (with its value, such as a sig_ id) first.
        const todo = personTodos(f, play).find((x) => x.neededBy !== "gate_a" && msg.startsWith(`${BUILD_BLOCKED}your to-do ${x.key}.`));
        if (todo?.done) {
          const value = loadSetup(f, play)?.external.find((x) => x.key === todo.key)?.value;
          return { ...retry, reason: `${todo.key} is recorded done${value ? ` (${cut(value, 60)})` : ""}: retry runs Build again, which reads it from setup.json` };
        }
        if (todo && loadSetup(f, play)) {
          return {
            action: "record_todo",
            command: `gw todo done ${ref} ${todo.key} --value "<its value, e.g. the sig_ id, if it has one>"`,
            needsHuman: true,
            reason: `${what}. Only the user can do this: once they have, they record it (with its value, if it has one), then gw retry ${ref} runs Build again`,
            review: retry.review,
            alternatives: [retry],
          };
        }
        return retry;
      }
      // Clay didn't take the test events Greenware makes for a signal: a retry sends them again, once a held add is approved.
      if (play.status === "blocked" && play.stage === "verify" && msg.startsWith(MADE_EVENTS_STOP)) {
        return { action: "retry", command: `gw retry ${ref}`, needsHuman: / --approve /.test(msg), reason: cut(msg, 400), review: existing(f, play, ["prereqs.json"]) };
      }
      // The engine couldn't confirm a signal Gate A approved as created paused: the person settles it in Clay. A retry
      // only re-reads (a create that may have reached Clay is never sent again), so lead with recording it.
      if (play.status === "blocked" && play.stage === "build" && msg.startsWith(SIGNAL_STOP)) {
        const key = personTodos(f, play).find((x) => x.engine && msg.includes(` ${x.key} `))?.key ?? "<key>";
        const retry: Next = { action: "retry", command: `gw retry ${ref}`, needsHuman: true, reason: `${cut(msg.slice(SIGNAL_STOP.length), 300)}. Retry once the user has done what it says (it never resends a create that may have reached Clay)`, review: existing(f, play, ["prereqs.json"]) };
        const gone = msg.includes(recreateCommand(play, key));
        if (gone) return { action: "record_todo", command: recreateCommand(play, key), needsHuman: true, reason: cut(msg.slice(SIGNAL_STOP.length), 300), review: retry.review, alternatives: [retry] };
        return /gw todo done/.test(msg)
          ? { action: "record_todo", command: `gw todo done ${ref} ${key} --value "<its sig_ id>"`, needsHuman: true, reason: `${cut(msg.slice(SIGNAL_STOP.length), 300)}`, review: retry.review, alternatives: [retry] }
          : retry;
      }
      // A rejected Clay login needs a person to sign in once; retrying before that repeats the same block.
      if (play.status === "blocked" && /clay_session_expired|Clay session expired/.test(msg)) {
        return {
          action: "retry",
          command: `gw retry ${ref}`,
          needsHuman: true,
          reason: `${cut(msg, 220)}. A person signs in once with \`gw client login ${play.client}\` in their own terminal; then this retry resumes the same attempt (only the checks run again, the stage agent does not)`,
          alternatives: [{ action: "logs", command: `gw logs ${ref} --json`, needsHuman: false, reason: "the stage's events" }],
        };
      }
      if (play.status === "manual" && msg.startsWith(GO_LIVE_REFUSED)) {
        return {
          action: "reopen",
          command: `gw reopen ${ref} --gate A --comment "<what golive.md should change instead>"`,
          needsHuman: true,
          reason: `${cut(msg.split(". gw reopen ")[0]!, 400)}: the user reopens Gate A so Plan writes other go-live edits, then approves again`,
          review: existing(f, play, ["golive.md"]),
        };
      }
      const ending = play.status === "blocked" && play.stage === "publish" ? wayOnStep(f, play, msg) : null;
      if (ending) return ending;
      if (play.status === "blocked" && (msg.includes(WENT_LIVE) || msg.includes(NOT_APPROVED) || msg.includes(LIVE_ALREADY))) {
        return {
          action: "retry",
          command: `gw retry ${ref}`,
          needsHuman: true,
          reason: `${cut(msg.replace(/^Publish: /, "").split(/\. (?:gw recorded nothing|Unpublish it)/)[0]!, 400)}. Only the user can unpublish it, in Clay: once they have, retry goes on. To keep that version instead, end this play with gw stop`,
        };
      }
      const said = msg.replace(/^Publish: /, "");
      const record = /gw client resolve-call \S+ \S+ did-not-happen/.exec(msg)?.[0] ?? null;
      const atPublish = play.status === "blocked" && play.stage === "publish";
      const lookFirst = { action: "resolve_call" as const, command: record, needsHuman: true };
      // Something outside the draft: that comes first, and an earlier publish only matters when it's the draft after all.
      if (atPublish && msg.includes(NO_ACCESS)) {
        const deny = /Deny (\S+) in Clay/.exec(msg)?.[1];
        return {
          action: "retry",
          command: `gw retry ${ref}`,
          needsHuman: true,
          reason: `${cut(said.split(/\. Clay shows no published version|\. This looks like/)[0]!, 400)}. ${NO_ACCESS}: the user fixes that in Clay first, then retry publishes the same draft`,
          alternatives: [
            ...(record ? [{ ...lookFirst, reason: "before reopening, when an earlier publish of it never went live in Clay" }] : []),
            { action: "reopen", command: reopenForDraft(play), needsHuman: true, reason: `when it's the draft after all${deny ? `, once ${deny} is denied in Clay` : record ? ", once every such publish is recorded" : ""}` },
          ],
        };
      }
      // Clay keeps answering with a request that was decided: publishing the same draft again only ends here again.
      if (atPublish && msg.includes(ALREADY_DECIDED)) {
        const reopen = { action: "reopen" as const, command: reopenForDraft(play), needsHuman: true };
        const what = `${cut(said.split(/, so approving it does nothing/)[0]!, 300)}, and publishing this draft again only asks for that one`;
        return record
          ? { ...lookFirst, reason: `${what}. Only the user records that nothing went live, once they have looked; then they reopen Gate B`, alternatives: [{ ...reopen, reason: "once every such publish is recorded" }] }
          : { ...reopen, reason: `${what}, so the user reopens Gate B: Build changes it as the comment says, and they approve again` };
      }
      // While a publish may still go live, Build doesn't get the draft: a person says what Clay shows.
      if (atPublish && msg.includes(MAY_LAND)) {
        if (saidWhatClayShows(f, play)) return { action: "retry", command: `gw retry ${ref}`, needsHuman: false, reason: SAID_IT };
        return {
          ...lookFirst,
          reason: `${cut(said.split(/\. If no (?:version of it went live|function was made)/)[0]!, 400)}. Only the user records that nothing went live, once they have looked; then gw retry goes on`,
          alternatives: [{ action: "retry", command: `gw retry ${ref}`, needsHuman: false, reason: "when a version is live, or once every such publish is recorded: it reads Clay first" }, { action: "stop", command: endPlay(play), needsHuman: true, reason: "when they can't tell what became of it: it ends the play" }],
        };
      }
      if (atPublish && (msg.includes(UNDECIDED) || /^Publish: Clay approval \S+ is pending/.test(msg))) {
        return { action: "retry", command: `gw retry ${ref}`, needsHuman: true, reason: `${cut(said.split(", so the play stays here")[0]!, 400)}${msg.includes(UNDECIDED) ? ", so it has to be denied" : ""}. Only the user can decide it, in Clay: once they have, retry goes on` };
      }
      // A function's request somebody denied: only a new Gate B approval sends another.
      if (play.status === "blocked" && play.stage === "publish" && /^Publish: Clay approval \S+ was denied/.test(msg)) {
        return { action: "reopen", command: reopenForDraft(play), needsHuman: true, reason: `${cut(said.split(", and this play")[0]!, 300)}, so the user reopens Gate B: Build changes it as the comment says, and they approve again` };
      }
      // Only a person can say what to change in the draft: Clay's answer doesn't show it, or Build's change didn't help.
      if (play.status === "blocked" && play.stage === "publish" && (msg.includes(UNCLEAR) || msg.includes(SAME_REFUSAL))) {
        return {
          action: "reopen",
          command: reopenForDraft(play),
          needsHuman: true,
          reason: `${cut(msg.replace(/^Publish: /, "").split(msg.includes(UNCLEAR) ? ". If it is, " : ". gw reopen ")[0]!, 400)}, so the user reopens Gate B: Build gets Clay's reason with the comment, and they approve again`,
          alternatives: [{ action: "retry", command: `gw retry ${ref}`, needsHuman: false, reason: "once something outside the draft is fixed: it publishes the same draft again" }],
        };
      }
      // An older gw stopped here on every refusal, with Clay's words and nothing after them; now that retry is the way back to Build (ORCHID-770).
      if (play.status === "blocked" && play.stage === "publish" && msg.startsWith("Publish: publish failed: Cannot publish") && !/Clay shows|gw retry/.test(msg)) {
        return {
          action: "retry",
          command: `gw retry ${ref}`,
          needsHuman: false,
          reason: `${cut(msg.replace(/^Publish: /, ""), 300)}. An older gw stopped here. gw retry asks Clay once more: when Clay names something in the draft, the play goes back to Build with that reason, and the user is asked at Gate B again; otherwise it stops with what to do`,
          alternatives: [{ action: "logs", command: `gw logs ${ref} --json`, needsHuman: false, reason: "the stage's events" }],
        };
      }
      if (play.status === "blocked" && /^Clay unavailable/.test(msg)) {
        return {
          action: "retry",
          command: `gw retry ${ref}`,
          needsHuman: false,
          reason: `${cut(msg, 200)}. Nothing in the output was judged wrong; retry once Clay answers (only the checks run again, the stage agent does not)`,
          alternatives: [{ action: "logs", command: `gw logs ${ref} --json`, needsHuman: false, reason: "the stage's events" }],
        };
      }
      // A Gate B rejection, or a draft Clay won't publish, with no build loop left stops here: only a fresh budget (--from) lets Build go on.
      if (play.status === "manual" && /no build loop left/.test(msg)) {
        return { action: "retry", command: `gw retry ${ref} --from ${play.stage}`, needsHuman: true, reason: `${cut(msg, 200)}; starting a fresh loop budget is the user's call` };
      }
      // Build was told twice that the plan and a send disagree: only a person can change the plan.
      const replan = play.status === "manual" && play.stage === "build" ? sendReplan(ref, play.attempts.at(-1)?.errors ?? []) : null;
      if (replan) {
        return {
          action: "reopen",
          command: replan,
          needsHuman: true,
          reason: `${title} couldn't do what the plan says of who gets what (${firstError(play)}). If the plan is wrong: the user reopens Gate A so Plan changes it, then approves again. If it is right, retry`,
          review: existing(f, play, ["plan.md"]),
          alternatives: [{ action: "retry", command: `gw retry ${ref}`, needsHuman: false, reason: "when the plan is right: Build tries again" }, { action: "logs", command: `gw logs ${ref} --json`, needsHuman: false, reason: "every attempt's errors" }],
        };
      }
      if (play.status === "manual" && play.attempts.at(-1)?.outcome === "flawed") {
        const unrun = play.stage === "verify" ? untestedSteps(f, play) : null;
        if (unrun?.sends) {
          return {
            action: "reopen",
            command: `gw reopen ${ref} --gate A --comment "<their words: what should become of the step>"`,
            needsHuman: true,
            reason: `no test ran ${unrun.names}. ${unrun.sends} sends or writes outside Clay, and Greenware lets no test run such a step, so this function can't pass Verify with it, whatever rows it has. The user says what should become of it, for example that the workflow that calls this function does it. The comment goes to Build, once Gate A is approved again`,
            review: existing(f, play, ["verification.md"]),
            alternatives: [{ action: "logs", command: `gw logs ${ref} --json`, needsHuman: false, reason: "every attempt's errors" }],
          };
        }
        if (unrun) {
          // Either the test rows or the step can be what is wrong, and gw can't tell which.
          return {
            action: "retry",
            command: `gw retry ${ref}`,
            needsHuman: true,
            when: unrun.rowless ? "to keep the step, once a test gets to it: here a row you type in counts" : "to keep the step, once a new row from a real source gets to it",
            reason: unrun.rowless
              ? `no test ran ${unrun.names}, and another Verify of the same draft stops there again unless a test gets to the step. This function is started by hand and has no source of real rows, so any row with the values that lead to the step counts, a typed one too, and so does a test of that step alone. The user decides which: keep the step, have it tested that way, then retry; or change or remove the step`
              : `no test ran ${unrun.names}, and another Verify of the same draft stops there again unless a new test row gets to the step. The user decides which: keep the step, add a real source row that gets to it, then retry; or change or remove the step`,
            review: existing(f, play, ["verification.md"]),
            alternatives: [
              { action: "reopen", command: `gw reopen ${ref} --gate A --comment "<their words: what the step should do>"`, needsHuman: true, when: "to change or remove the step", reason: "the comment goes to Build, once Gate A is approved again" },
              { action: "logs", command: `gw logs ${ref} --json`, needsHuman: false, reason: "every attempt's errors" },
            ],
          };
        }
        if (draftMayStand(f, play)) {
          return {
            action: "retry",
            command: `gw retry ${ref} --from verify`,
            needsHuman: true,
            when: "to test the draft as it is",
            reason: `Build changed nothing in Clay since the last ruling, and stops there again unless there is something to change. The user decides which: the draft is right as it is and Verify tests it again, or it has to change and the comment says how`,
            review: existing(f, play, ["build.md"]),
            alternatives: [
              { action: "reopen", command: `gw reopen ${ref} --gate A --comment "<their words: what to change in the draft>"`, needsHuman: true, when: "to have the draft changed", reason: "the comment goes to Build, once Gate A is approved again" },
              { action: "logs", command: `gw logs ${ref} --json`, needsHuman: false, reason: "every attempt's errors" },
            ],
          };
        }
        const half = draftHalfChanged(play);
        if (half !== null) {
          return {
            action: "retry",
            command: `gw retry ${ref} --from build`,
            needsHuman: true,
            when: "to have Build finish what it started",
            reason: `Build changed nothing in Clay since the last ruling, and before it had started to change the draft (${half}). So it isn't the draft that was tested, and it can't be kept as it is. The user decides which: Build goes on with it, or a new comment says what to change`,
            review: existing(f, play, ["build.md"]),
            alternatives: [
              { action: "reopen", command: `gw reopen ${ref} --gate A --comment "<their words: what to change in the draft>"`, needsHuman: true, when: "to say what to change instead", reason: "the comment goes to Build, once Gate A is approved again" },
              { action: "logs", command: `gw logs ${ref} --json`, needsHuman: false, reason: "every attempt's errors" },
            ],
          };
        }
        // The agent was shown these errors and still couldn't clear them, so a bare retry repeats the same run.
        return {
          action: "retry",
          command: `gw retry ${ref}`,
          needsHuman: false,
          reason: `${title} failed validation after the agent saw the errors (${firstError(play)}). Read them all with gw logs; if the cause is in the client's files or settings (standards, decisions, gw client refresh), fix that first, then retry`,
          alternatives: [{ action: "logs", command: `gw logs ${ref} --json`, needsHuman: false, reason: "every attempt's errors" }],
        };
      }
      if (blockedOnPlan(play)) {
        return {
          action: "reopen",
          command: `gw reopen ${ref} --gate A --comment "<their words: what the plan should use instead>"`,
          needsHuman: true,
          reason: `${title} can't do what the approved plan says (${firstError(play)}), and a retry stops there again: the user reopens Gate A so Plan changes it, then approves again`,
          alternatives: [
            { action: "retry", command: `gw retry ${ref}`, needsHuman: true, reason: "only if what the plan names has been put right outside Greenware since" },
            { action: "logs", command: `gw logs ${ref} --json`, needsHuman: false, reason: "the stage's events" },
          ],
        };
      }
      const held = heldUntil(play);
      if (held) return { action: "retry", command: `gw retry ${ref}`, needsHuman: false, reason: `${held}. Then retry`, alternatives: [{ action: "logs", command: `gw logs ${ref} --json`, needsHuman: false, reason: "the stage's events" }] };
      return {
        action: "retry",
        command: `gw retry ${ref}`,
        needsHuman: false,
        reason: `fix the cause first (${firstError(play)}), then retry`,
        alternatives: [{ action: "logs", command: `gw logs ${ref} --json`, needsHuman: false, reason: "the stage's events" }],
      };
    }
    case "stopped": {
      if (unfinishedMove(f, play)) return heldStep(f, play);
      const look = lookFirst(f, play);
      if (look) return { ...afterLooking(play, look.why), action: "resume" };
      const open = play.stage === "clarify" ? openQuestions(loadQuestions(f, play)).length : 0;
      const questions = play.stage !== "clarify" || !loadQuestions(f, play) ? "" : open ? `; ${open} Clarify question${open === 1 ? " is" : "s are"} still open (gw questions ${ref}), and retry goes back to waiting on them` : "; every Clarify question is answered, so retry continues the play";
      return { action: "resume", command: `gw retry ${ref}`, needsHuman: true, reason: `a person stopped it (${cut(msg.replace(/^Stopped by [^:]+: /, ""), 200)})${questions}; resume only with their OK` };
    }
    case "retired":
      return { action: "none", command: null, needsHuman: false, reason: `retired: its Clay resources were cleaned up and nothing resumes it. Start a new play (gw idea ${play.client} "<idea>"); gw retire ${ref} --confirm finishes any cleanup still pending` };
    case "done": {
      const paused = pausedStep(f, play);
      if (paused) return paused;
      if (play.deliverable === "segment") return { action: "none", command: null, needsHuman: false, reason: "saved audience; read segment-saved.json for its ID and segment-count.json for its measured membership" };
      if (play.deliverable === "function") return { action: "none", command: null, needsHuman: false, reason: `published reusable function; read published.json for the function ID${sourceSaid(f, play)}` };
      if (play.deliverable === "routine") return { action: "none", command: null, needsHuman: false, reason: `published function registered as a routine; read published.json for the routine and function IDs${sourceSaid(f, play)}` };
      if (play.deliverable === "one_off_search") return { action: "none", command: null, needsHuman: false, reason: "search finished; read deliverables/results.json (or results.csv) and its stoppedBecause, and mayBeMissing and paidNotHere if they are there" };
      const results = exportCommands(f, play);
      return { action: "none", command: null, needsHuman: false, reason: `done${play.liveNotes ? `; ${play.liveNotes.wrong ? "it is live, but a step that writes or sends stays off" : play.liveNotes.lines.length ? "read which steps stay off" : "read what couldn't be checked"} (gw show ${ref})` : ""}; read deliverables/README.md${results.length ? `; results: ${results.join(", ")}` : ""}${owedSummary(f, play) ? `; ${owedSummary(f, play)} (gw show ${ref})` : ""}`, ...(results.length ? { results } : {}) };
    }
  }
}

/** What a function play that is done says of the workflow it was made from, when that is live or couldn't be read. */
function sourceSaid(f: Factory, play: PlayState): string {
  const known = sourceKnown(f, play);
  return known ? `; ${known.live ? "its source workflow is live in Clay, and nobody approved that" : "whether its source workflow is live in Clay couldn't be read"} (gw show ${refString(play)})` : "";
}

/** The approval in a command, on its own or after the to-dos it records first. */
const APPROVES = /(?:^|&& )gw approve (\S+)/;

/** The ways on, when the choice between them is the person's and gw recommends none. */
export const waysOf = (n: Next): Next[] => (n.command === null ? (n.alternatives ?? []).filter((a) => a.action === n.action && a.command) : []);

/** A step printed beside what the gate shows: its approval names the hash of exactly that, so it approves nothing the reader didn't see. */
export const boundTo = (n: Next, hash: string | null | undefined): Next => ({
  ...n,
  command: hash && n.command && APPROVES.test(n.command) && !n.command.includes(" --expect ") ? `${n.command} --expect ${hash}` : n.command,
  ...(n.alternatives ? { alternatives: n.alternatives.map((a) => boundTo(a, hash)) } : {}),
});

/** A step printed where the gate's review isn't: `gw show` prints that review and the approval bound to it, so nobody is handed a yes to a list they weren't shown. */
export function showFirst(n: Next): Next {
  const unseen = (command: string | null) => (command && !command.includes(" --expect ") ? APPROVES.exec(command)?.[1] : undefined);
  const ref = unseen(n.command) ?? waysOf(n).map((a) => unseen(a.command)).find(Boolean);
  return {
    ...n,
    command: ref ? `gw show ${ref}` : n.command,
    ...(n.alternatives ? { alternatives: n.alternatives.filter((a) => !unseen(a.command)) } : {}),
  };
}

/** `next: <reason> → <command> · or <command> (<reason>)`, one line. Several ways on with none recommended: `next: <reason> · either <command> (<reason>) · or …`. */
export function renderNext(n: Next): string {
  const head = n.command ? `${n.reason} → ${n.command}` : n.reason;
  const either = waysOf(n).length > 1;
  const alts = (n.alternatives ?? []).filter((a) => a.command).map((a, i) => ` · ${either && !i ? "either" : "or"} ${a.command} (${a.reason})`);
  return `next: ${head}${alts.join("")}`;
}
