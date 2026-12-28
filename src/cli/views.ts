/**
 * What `gw` prints about plays, as text lines and as `--json` objects. Pure reads through src/core; the
 * engine's rules (next step, run state) come from core, never re-derived here.
 */
import { playNow } from "../core/confirmed.ts";
import { damageFrom, type GateReplan, gateReplan, type PlayDamage, replanSummary } from "../core/gate-replan.ts";
import { BUILD_BLOCKED } from "../core/blocked-build.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "../core/factory.ts";
import { type LedgerStart, readLedger, resolveCallCommand } from "../core/ledger.ts";
import { type GateReview, isGateApproved, pendingRulings, tryReview } from "../core/gates.ts";
import { lostLines } from "../core/spent-record.ts";
import { gateCreditWarning, stoppedOn } from "../core/checks.ts";
import { type LiveCosts, liveCostsOf } from "../core/gate-block.ts";
import type { Cost } from "../core/live-cost.ts";
import { lastCheckOf, sourceKnown } from "../core/check.ts";
import { draftEstimate, measuredCredits, planEstimate, spentCredits } from "../core/credits.ts";
import { creditLimit } from "../core/meter.ts";
import { type DecidedSincePlan, decidedSincePlan } from "../core/decided.ts";
import { blockLines, type GateBlock, gateBlock, gateWarnings } from "../core/gate-block.ts";
import { type PlanAudience, planAudiencesSinceGateA } from "../core/plan-audiences.ts";
import { gateBReport, gateReviewFiles } from "../core/review.ts";
import { currentRulings } from "../core/rulings.ts";
import { isHeld } from "../core/hold.ts";
import { holderName, inspectRun, knownPid, openAttempt, type RunInspection } from "../core/lease.ts";
import { boundTo, type Next, nextStep, showFirst, WINDOW_PAUSED } from "../core/next.ts";
import { playDamage } from "../core/inbox.ts";
import { buildsFunction, stageDef } from "../core/pipeline.ts";
import { owedTodos } from "../core/owed.ts";
import { type PlayRef, playDir, readEvents, refString } from "../core/play.ts";
import { currentReading } from "../core/reading.ts";
import { type WriteSaid, writesSaid } from "../core/write-lines.ts";
import { quotedSaid } from "../core/advice.ts";
import { acceptedDefaults, assumedAnswers, changeAssumed, loadQuestions, openQuestions, questionPrint, questionsPrint } from "../core/questions.ts";
import { standingAnswers, standingFor } from "../core/standing-answers.ts";
import { waitingSince } from "../core/waits.ts";
import type { AttemptStamp, PlayEvent, PlayState } from "../core/schemas.ts";
import { dim, headline, nextLine, red, termWidth, truncate, visibleLength, wrap, wrapHanging, wrapCommand } from "./format.ts";

export const ARTIFACTS = ["breakdown.md", "questions.md", "research.md", "spec.md", "contract.json", "requirements.json", "needs-ruling.md", "segment.json", "segment-count.json", "segment-saved.json", "plan.md", "workflow.mmd", "prereqs.json", "source-workbook.json", "conversion.json", "golive.md", "build.json", "snapshot.json", "verification.md", "verification.json", "audit.md", "audit.json", "published.json", "deliverables/README.md"];

/** What a person ruled on, for the snapshot under review; "sentToBuild" findings no later passing run has confirmed yet. */
function rulingsJson(f: Factory, play: PlayState) {
  const r = currentRulings(f, play);
  return { accepted: r.accepted.map((x) => x.text), sentToBuild: r.sent.map((x) => x.text), fixed: r.fixed.map((x) => x.text), ...(r.kept.length ? { ruledUnchanged: r.kept.map((x) => x.text) } : {}), otherRulings: r.other };
}

/** `acme/p-01  Clarify · waiting_human · <message>` */
export function playLine(play: PlayState): string {
  return `${refString(play)}  ${stageDef(play.stage).title} · ${play.status}${play.statusMessage ? ` · ${play.statusMessage}` : ""}`;
}

/**
 * Exit code for where a play is (docs/reference/cli.mdx "Exit codes"): 3 when it needs fixing (blocked,
 * manual, or `running` with nobody running it), else 0.
 */
export function playExitCode(f: Factory, play: PlayState, run?: RunInspection): number {
  if (play.status === "blocked" || play.status === "manual") return 3;
  if (play.status === "running" && (run ?? inspectRun(f, play)).state === "stale") return 3;
  return 0;
}

/** The run, as JSON: who runs it and since when (live), or why nobody does (stale). */
export function runJson(play: PlayState, r: RunInspection): { state: RunInspection["state"]; pid?: number | null; host?: string; since?: string; reason: string } {
  const since = r.lease?.startedAt ?? openAttempt(play)?.startedAt;
  return { state: r.state, ...(r.state === "live" && r.lease ? { pid: knownPid(r.lease.pid), host: r.lease.host } : {}), ...(since && r.state !== "idle" ? { since } : {}), reason: r.reason };
}

/** The text lines for a play's run state (only when something runs it, or should). */
export function runLines(play: PlayState, r: RunInspection): string[] {
  const ref = refString(play);
  if (r.state === "live" && r.lease) return [`run: live · ${holderName(r.lease)} since ${r.lease.startedAt} (heartbeat ${r.lease.heartbeatAt})`];
  if (r.state === "stale") return [`run: interrupted · ${r.reason} (gw retry ${ref} recovers it)`];
  return [];
}

/** What a run costs: measured from the draft's completed test runs, Clay's estimate of the draft, and the plan's figure. */
const tenth = (n: number) => Math.round(n * 10) / 10;
function credits(f: Factory, play: PlayState) {
  const m = measuredCredits(f, play);
  const e = draftEstimate(f, play);
  const s = spentCredits(f, play);
  const costs = m && liveCostsOf(f, play);
  const of = (c: Cost) => ({ average: tenth(c.low), most: tenth(c.high), atLeast: c.atLeast });
  const part = (p: LiveCosts["month"] | null) => (p === null ? null : "why" in p ? { unknown: p.why } : { runs: tenth(p.runs), ...of(p.cost) });
  const month = costs && !("why" in costs.month) ? costs.month.cost : null;
  return {
    /** The mean of the completed whole test runs of the draft; null when none has completed. `perMonth` is the most a month is known to cost once live, and only the least it can come to when `perMonthAtLeast`. */
    measured: m && { perRun: m.total, data: m.data, action: m.action, highest: m.highest, runs: m.runs, perMonth: month && Math.round(month.high), ...(month?.atLeast.length ? { perMonthAtLeast: true } : {}) },
    /** What it costs once live, as Gate B says it. With a reason in `atLeast`, `most` is only the least it can come to. */
    live: costs?.record ? { run: of(costs.record), pass: part(costs.pass), month: part(costs.month) } : null,
    /** Clay's estimate, data plus action credits per run; null until Build, or when either part is unknown. Nothing is refused on it. */
    estimated: e?.total ?? null,
    data: e?.data ?? null,
    action: e?.action ?? null,
    /** True when the graph fans out: the three estimates above are per-item floors. */
    atLeast: e?.atLeast ?? false,
    /** The draft's snapshot.json can't be used, and why: the estimates above are unknown. */
    ...(e?.problem ? { problem: e.problem } : {}),
    planned: planEstimate(f, play)?.perRun ?? null,
    perMonth: planEstimate(f, play)?.perMonth ?? null,
    /** Against the cap. `assumed` is the part of it Clay has not shown: a paused run, or one with no usable cost. */
    spent: s.total,
    assumed: s.assumed,
    /** Runs of the workflow that no test call of the play started. Not in `spent`. */
    others: s.others,
    cap: creditLimit(f, play),
  };
}

/** The one next step of a damaged play, whatever its stage: nothing else can be offered on it. */
export const repairStep = (d: PlayDamage): Next => ({ action: "repair", command: "gw doctor", needsHuman: true, reason: `it can't be read (${d.problem}); gw doctor says how to put it back` });

/** A play's next step, or the repair when a file of it or of its client can't be read. */
export function soundStep(f: Factory, play: PlayState, run?: RunInspection): Next {
  const damage = playDamage(f, play);
  return damage ? repairStep(damage) : nextStep(f, play, run);
}

/**
 * A damaged play as a `gw status --json` item: the usual keys with what is still known (`status` is "damaged" when
 * state.json itself can't be read), plus `damaged` with the file and what is wrong.
 */
export function damagedStatusItem(d: PlayDamage, play?: PlayState) {
  const next = repairStep(d);
  return { ref: d.ref, client: d.client, id: d.id, stage: play?.stage ?? null, status: play?.status ?? ("damaged" as const), statusMessage: play?.statusMessage ?? null, updatedAt: play?.updatedAt ?? null, credits: null, damaged: { file: d.file, problem: d.problem }, next };
}

/** One compact `gw status --json` item. */
export function statusItem(f: Factory, play: PlayState) {
  const damage = playDamage(f, play);
  if (damage) return damagedStatusItem(damage, play);
  try {
    return soundItem(f, play);
  } catch (e) {
    return damagedStatusItem(damageFrom(f, play, e), play); // a file only this item needs, such as the client's ledger
  }
}

function soundItem(f: Factory, state: PlayState) {
  const play = playNow(f, state);
  const r = inspectRun(f, play);
  const since = waitingSince(f, play);
  return {
    ref: refString(play),
    client: play.client,
    id: play.id,
    stage: play.stage,
    status: play.status,
    statusMessage: play.statusMessage ?? null,
    updatedAt: play.updatedAt,
    ...(since ? { waitingSince: since } : {}),
    credits: credits(f, play),
    ...(play.status === "running" || r.state === "live" ? { run: runJson(play, r) } : {}),
    next: showFirst(nextStep(f, play, r)), // the review isn't here, so neither is a yes to it
  };
}

/** The execution stamp of the latest successful Build attempt, or the latest stamped attempt (ORCHID-424). */
export function builtByStamp(play: PlayState): AttemptStamp | null {
  const build = [...play.attempts].reverse().find((a) => a.stage === "build" && a.outcome === "success" && a.stamp);
  if (build?.stamp) return build.stamp;
  return [...play.attempts].reverse().find((a) => a.stamp)?.stamp ?? null;
}

/** One-line execution identity for `gw show` (ORCHID-424). */
export function formatStamp(s: AttemptStamp, label = "built by"): string {
  return [
    `${label} gw ${s.engine}`,
    s.model ? `model ${s.model}${s.effort ? ` (${s.effort})` : ""}` : null,
    s.promptHash ? `prompt ${s.promptHash.slice(0, 8)}` : null,
    s.clayVersion ? `Clay ${s.clayVersion}` : null,
    s.workspaceId ? `${s.mode} (${s.workspaceId})` : s.mode,
  ].filter(Boolean).join(" · ");
}

function lastAttemptJson(play: PlayState) {
  const a = play.attempts.at(-1);
  return a ? { stage: a.stage, attempt: a.attempt, outcome: a.outcome ?? null, errors: a.errors, startedAt: a.startedAt, endedAt: a.endedAt ?? null, stamp: a.stamp ?? null } : null;
}

/** A gate its approval would refuse on the artifacts alone, for `--json`: null when it can be decided as it stands. */
function replanJson(f: Factory, play: PlayState) {
  const r = gateReplan(f, play);
  return r ? { checks: r.checks, to: r.to, plannedUnder: r.plannedUnder, command: r.command } : null;
}

/** `gw show --json`. */
const waitingReview = (f: Factory, play: PlayState): GateReview | null => {
  const { gate } = stageDef(play.stage);
  return gate ? tryReview(f, play, gate) : null;
};

/** `now`: the gate's review, for a caller that prints this and says when it did. */
export function showJson(f: Factory, state: PlayState, now: GateReview | null = waitingReview(f, state)) {
  const play = playNow(f, state);
  const r = inspectRun(f, play);
  const dir = playDir(f, play);
  const gate = stageDef(play.stage).gate;
  let gateJson: { id: "A" | "B"; writes: WriteSaid[]; replan: ReturnType<typeof replanJson>; approved: boolean; hash: string | null; creditWarning: string | null; needsRuling: string | null; blocked: { key: string; need: string; recommendation?: string }[]; review: string[]; block: GateBlock; decidedSincePlan: DecidedSincePlan; audiences?: PlanAudience[]; summary: string[]; warnings: string[]; report?: ReturnType<typeof gateBReport> } | undefined;
  if (gate) {
    const pending = gate === "A" ? pendingRulings(f, play) : { needsRuling: null, blocked: [], unreadable: null };
    const block = gateBlock(f, play, gate, { ...now, planLines: Infinity });
    gateJson = {
      id: gate,
      approved: isGateApproved(f, play, gate),
      hash: now?.hash ?? null,
      creditWarning: gateCreditWarning(f, play, gate),
      needsRuling: pending.needsRuling,
      blocked: pending.blocked.map((b) => ({ key: b.key, need: b.need, ...(b.recommendation ? { recommendation: b.recommendation } : {}) })),
      review: gateReviewFiles(f, play, gate),
      block,
      decidedSincePlan: decidedSincePlan(f, play, gate),
      ...(gate === "B" ? { audiences: planAudiencesSinceGateA(f, play) } : {}),
      summary: blockLines(block).map((l) => l.text),
      writes: writesSaid(f, play, gate, now?.steps),
      ...(gate === "B" ? { report: gateBReport(f, play, now?.steps) } : {}),
      warnings: [...gateWarnings(block), ...[interruptedWarning(play.client, interruptedClayCalls(f, play))].filter((w) => w !== null)],
      replan: replanJson(f, play),
    };
  }
  const took = acceptedDefaults(f, play);
  return {
    ref: refString(play),
    stage: play.stage,
    stageTitle: stageDef(play.stage, play.deliverable).title,
    deliverable: play.deliverable,
    status: play.status,
    statusMessage: play.statusMessage ?? null,
    idea: play.idea,
    blueprint: play.blueprint,
    dir,
    reading: currentReading(f, play),
    artifacts: ARTIFACTS.filter((x) => existsSync(join(dir, x))),
    openQuestions: openQuestions(loadQuestions(f, play)).map((q) => q.id),
    questionsPrint: questionsPrint(loadQuestions(f, play)),
    assumed: assumedAnswers(loadQuestions(f, play)).map((x) => ({ id: x.id, priority: x.priority, question: x.question, answer: x.answer ?? null, by: x.answeredBy === "agent" ? "agent" : "default", ...(took.has(x.id) ? { accepted: true } : {}), change: changeAssumed(f, play, x.id) })),
    stoppedOn: stoppedOn(f, play),
    ...rulingsJson(f, play),
    ...(gateJson ? { gate: gateJson } : {}),
    openTodos: play.deliverable === "workflow" ? owedTodos(f, play).map(({ needsValue: _, ...x }) => x) : [],
    ...(notesNow(f, play) ? { liveNotes: notesNow(f, play) } : {}),
    ...(existsSync(join(dir, "published.json")) ? { lastCheck: lastCheckOf(f, play) } : {}),
    lastAttempt: lastAttemptJson(play),
    builtBy: builtByStamp(play),
    run: runJson(play, r),
    credits: credits(f, play),
    interruptedClayCalls: interruptedClayCalls(f, play).map(({ callId, ts, stage, args, class: cls }) => ({ callId, ts, stage, args, class: cls })),
    buildLoops: play.buildLoops,
    next: boundTo(nextStep(f, play, r), now?.hash),
  };
}

/** A function play's notes are about its source workflow, and a later check that could read it knows better. */
export const notesNow = (f: Factory, play: PlayState): PlayState["liveNotes"] => (buildsFunction(play.deliverable) && sourceKnown(f, play)?.by !== "publish" ? undefined : play.liveNotes);

/** What the last gw check found of a play that went live. gw show never calls Clay, so what nobody checked is said too. */
export function lastCheckLines(f: Factory, play: PlayState): { text: string; warn?: true }[] {
  const last = lastCheckOf(f, play);
  if (!last) return buildsFunction(play.deliverable) ? [{ text: "" }, { text: `Not checked since it was published: gw check ${play.client} reads whether the function, or the workflow it was made from, is live in Clay as approved.` }] : [];
  const found = [...last.found.map((x) => `${x.kind}: ${x.title}`), ...last.couldNotCheck.map((x) => `couldn't check: ${x}`)];
  return found.length ? [{ text: "" }, { text: `The last gw check (${last.at.slice(0, 16).replace("T", " ")} UTC) found:` }, ...found.map((x) => ({ text: `- ${x}`, warn: true as const }))] : [];
}

/** This play's Clay calls that started and never answered (ORCHID-239): Clay may have done the work and spent credits. */
export function interruptedClayCalls(f: Factory, play: PlayState): LedgerStart[] {
  return readLedger(f, play.client, undefined, lostLines(f, play)).interrupted.filter((s) => s.play === refString(play));
}

/** The warning `gw show` prints for them, or null. */
export function interruptedWarning(clientId: string, calls: LedgerStart[]): string | null {
  if (!calls.length) return null;
  const n = calls.length;
  const list = calls.map((c) => `${c.ts} ${c.stage}: clay ${c.args.join(" ")} (call ${c.callId})`).join("; ");
  return `${n} Clay call${n === 1 ? "" : "s"} started and never answered, so Clay may have done the work and spent credits: ${list}. Check ${n === 1 ? "it" : "each"} in Clay before running ${n === 1 ? "it" : "them"} again, then record what you found: ${resolveCallCommand(clientId, calls[0]!.callId)}`;
}

/** `gw questions --json`. */
export function questionsJson(f: Factory, play: PlayState) {
  const q = loadQuestions(f, play);
  const standing = standingAnswers(f, play.client);
  return {
    ref: refString(play),
    reading: currentReading(f, play),
    open: openQuestions(q).map((x) => x.id),
    print: questionsPrint(q),
    questions: (q?.questions ?? []).map((x) => ({
      id: x.id,
      priority: x.priority,
      status: x.status,
      question: x.question,
      print: questionPrint(x),
      why: x.why,
      default: x.default,
      standingAnswers: standingFor(standing, x).map((a) => ({ key: a.key, answer: a.answer, play: a.play })),
      answer: x.answer ?? null,
      answeredBy: x.answeredBy ?? null,
    })),
    next: showFirst(soundStep(f, play)),
  };
}

const TEXT_CAP = 500;
const FIELD_CAP = 1000;

/** Cap long strings in place of cutting the line: a capped field ends in "…" and the event gets `truncated: true`. */
function capStrings(v: unknown, cap: number, hit: { cut: boolean }): unknown {
  if (typeof v === "string") {
    if (v.length <= cap) return v;
    hit.cut = true;
    return `${v.slice(0, cap)}…`;
  }
  if (Array.isArray(v)) return v.map((x) => capStrings(x, cap, hit));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, capStrings(x, cap, hit)]));
  return v;
}

/** What an agent's tool call touched: a file, the start of a command, a pattern or a URL. */
export function toolTarget(input: unknown): string | null {
  const i = (input ?? {}) as Record<string, unknown>;
  const v = i.file_path ?? i.path ?? (typeof i.command === "string" ? i.command.slice(0, 200) : undefined) ?? i.pattern ?? i.url ?? i.query;
  return v === undefined || v === null ? null : String(v);
}

/** Errors a person must read whole: a stage's errors and a status change's message are never capped. */
function uncut(e: PlayEvent): boolean {
  return e.type === "stage.ended" || e.type === "status.changed";
}

/** One `gw logs --json` line (an object; the caller stringifies it). */
export function logEventJson(e: PlayEvent): Record<string, unknown> {
  const base = { ts: e.ts, stage: e.stage ?? null, type: e.type };
  if (e.type === "agent.tool") return { ...base, data: { name: e.data.name ?? null, target: toolTarget(e.data.input) } };
  if (e.type === "agent.text") {
    const text = String(e.data.text ?? "");
    return { ...base, data: { text: text.length > TEXT_CAP ? `${text.slice(0, TEXT_CAP)}…` : text }, ...(text.length > TEXT_CAP ? { truncated: true } : {}) };
  }
  if (uncut(e)) return { ...base, data: e.data };
  const hit = { cut: false };
  const data = capStrings(e.data, FIELD_CAP, hit);
  return { ...base, data, ...(hit.cut ? { truncated: true } : {}) };
}

/** One `gw logs` text line: full date-time, stage, type, data (errors uncut). */
export function logEventLine(e: PlayEvent): string {
  const ts = e.ts.slice(0, 19).replace("T", " ");
  let data: string;
  if (e.type === "agent.tool") data = `${String(e.data.name ?? "")} ${toolTarget(e.data.input) ?? ""}`.trim();
  else if (uncut(e)) data = JSON.stringify(e.data);
  else data = JSON.stringify(e.data).slice(0, 160);
  return `${ts} ${(e.stage ?? "").padEnd(9)} ${e.type.padEnd(15)} ${data}`;
}

/** Events that carry an error: a stage ending other than success, a play stopping blocked or manual. */
export function isErrorEvent(e: PlayEvent): boolean {
  if (e.type === "stage.ended") return Array.isArray(e.data.errors) && e.data.errors.length > 0;
  if (e.type === "status.changed") return e.data.to === "blocked" || e.data.to === "manual";
  if (e.type === "clay.call") return typeof e.data.exitCode === "number" && e.data.exitCode !== 0;
  if (e.type === "agent.result") return e.data.ok === false;
  return false;
}

export type { PlayRef };

// ---- Human text views (src/cli/OUTPUT-STYLE.md). `--json` never goes through these. ----

/** The board's status word for a play (OUTPUT-STYLE rule 7). */
export function statusLabel(play: PlayState): string {
  switch (play.status) {
    case "waiting_human":
      return "waiting on you";
    case "gate":
      return `at Gate ${stageDef(play.stage).gate ?? (play.stage === "gate_b" ? "B" : "A")}`;
    default:
      return play.status;
  }
}

/**
 * A short, plain-words summary of why the play is where it is (about 60 characters; a stopped play's whole stop
 * reason); the full text is in `gw show`.
 */
export function statusSummary(play: PlayState, replan?: GateReplan | null, needs?: string | null): string {
  const msg = (play.statusMessage ?? "").trim();
  const failed = /^(.+?) failed validation \d+ times?:/.exec(msg);
  if (failed) return `${failed[1]} failed validation`;
  switch (play.status) {
    case "gate":
      // A gate its approval would refuse (gateReplan): it isn't ready for review, it needs a replan.
      return replan ? replanSummary(replan) : needs ?? "review and decide";
    case "running":
      return stageDef(play.stage, play.deliverable).title;
    case "ready":
      return msg ? headline(msg) : `${stageDef(play.stage, play.deliverable).title} next`;
    case "waiting_human":
      // "2 questions waiting for you (Clarify round 1 of 2)": the status word already says who it waits on.
      return headline(msg.replace(/ waiting for you/, "").replace(/\s*\(Clarify round[^)]*\)/, ""));
    case "stopped":
      // "Stopped by sam: Client paused the project", whole: who stopped it and why. Only the caller's width cuts it
      // (ORCHID-331: headline() split it at the colon, leaving "Stopped by sam").
      return (msg.split("\n")[0] ?? "").trim().replace(/[.:;]$/, "");
    default:
      return msg ? headline(msg) : "";
  }
}

/** What a view says of a play whose process is gone, instead of "is running". */
export const cutShortLine = (play: PlayState): string => `${stageDef(play.stage, play.deliverable).title} stopped partway: nothing is running it.`;

/** `manual · Plan failed validation`: the board's status cell. With `run`, a play whose process died, or that nothing runs (unrun), says so. */
export function statusCell(play: PlayState, replan?: GateReplan | null, run?: Pick<RunInspection, "state">, needs?: string | null): string {
  if (run?.state === "stale" && play.status === "ready") return `not started · nothing is running ${stageDef(play.stage, play.deliverable).title}`;
  if (run?.state === "stale") return `interrupted · ${stageDef(play.stage, play.deliverable).title} stopped partway`;
  const s = statusSummary(play, replan, needs);
  return s ? `${statusLabel(play)} · ${s}` : statusLabel(play);
}

/**
 * Order for the board and `gw status`: what needs someone first, then what is running, then plays a person
 * stopped, finished plays last (ORCHID-303: an old stopped play no longer leads the list).
 */
export function attentionRank(play: PlayState): number {
  return { manual: 0, blocked: 0, waiting_human: 1, gate: 1, running: 2, ready: 2, stopped: 3, done: 5, retired: 6 }[play.status];
}

/** Placeholders written for agents ("<the user's reason>") read as the person's own when a person sees them. */
export function forPerson(command: string): string {
  return command.replace(/<the user's /g, "<your ").replace(/<their /g, "<your ").replace(/<the user's>/g, "<yours>");
}

const DECIDE: ReadonlySet<string> = new Set(["approve_gate", "reject_gate", "rule", "accept_or_reopen", "fix_findings", "reopen"]);

/**
 * The step a person takes, as a command and a short hint, or null when nothing is left to run. `board`
 * points decisions at `gw show` (read first, then decide); `show` gives the decision's own command, but an approval only
 * with the hash of what was shown; `review` is under the review itself, where every command stands.
 */
export function humanNext(play: PlayState, step: Next, view: "board" | "show" | "review" = "show"): { command: string; hint?: string } | null {
  const n = view === "review" ? step : showFirst(step);
  if (!n.command) return null;
  const ref = refString(play);
  // Never the bare gw run: a person says which client first, and gw show has both commands.
  if (isHeld(play)) return { command: `gw show ${ref}`, hint: n.command.startsWith("gw run ") ? "say which client it is for" : "its move was cut short" };
  const gate = stageDef(play.stage).gate;
  if (n.when) return { command: `gw show ${ref}`, hint: "read the two ways on, and choose" };
  if (view === "board" && DECIDE.has(n.action)) return { command: `gw show ${ref}`, hint: n.replan ? `Gate ${gate} needs a replan: see why, then reject` : gate && play.status === "gate" ? `review Gate ${gate}, then approve or reject` : "read what it needs you to rule on" };
  // None for a command that decides or keeps a person's words: a # there is theirs (src/core/comments.ts).
  const hint: Record<string, string> = {
    run: "starts it in the background",
    wait: "still running",
    open_tab: n.reason.startsWith("it hasn't started") ? "starts it: nothing is running it" : n.reason.startsWith(WINDOW_PAUSED) ? "goes on in a new tab: its window is paused" : "its Herdr tab runs it",
    attend: "its agent needs you",
    answer: "answer its questions",
    supply_list: "save the suppression list it needs",
    record_todo: "when it is done, with its value",
    retry: play.status === "blocked" && play.stage === "build" && (play.statusMessage ?? "").startsWith(BUILD_BLOCKED) ? "after your to-do is done" : play.status === "blocked" && /clay_session_expired|Clay session expired/.test(play.statusMessage ?? "") ? "after signing in with gw client login" : play.status === "manual" || play.status === "blocked" ? "after fixing the cause" : "recovers the run",
    resume: play.status === "done" ? "still paused: starts it again" : "resumes a stopped play",
    pause: "stops what starts it",
    check: step.reason.includes("still paused") ? "still paused, but something live can start it" : "part of it may be running",
    logs: "what happened in the stage",
    login: "its Clay login expired: sign in again first",
  };
  return { command: forPerson(n.command), hint: hint[n.action] };
}

/** The ways on when a person has to choose one, each case with its command under it, whole and pasteable; null for any other step. */
export function choiceLines(n: Next, width = termWidth()): string[] | null {
  if (!n.when) return null;
  return [n, ...(n.alternatives ?? [])].filter((x) => x.when && x.command).flatMap((x, i) => {
    const command = wrapCommand(forPerson(x.command!), width - 6, "      ");
    return [...wrap(`${i ? "or" : "next"}, ${x.when}:`, width, "  ").map((l, k) => (k ? l : l.trimStart())), `  → ${command[0]}`, ...command.slice(1)];
  });
}

/** `next: <command>   # hint`, the hint dropped when the line wouldn't fit. A command is never cut: it must paste whole. */
export function fittedNext(next: { command: string; hint?: string }, width = termWidth()): string {
  const full = nextLine(next.command, next.hint);
  return visibleLength(full) <= width ? full : nextLine(next.command);
}

/** Every way on, when gw recommends none: what each leads to, then its whole command on a line of its own, so it pastes. */
export function waysLines(ways: readonly Next[], width = termWidth(), lead = "next:"): string[] {
  const does = (text: string) => wrapHanging(`- ${text}`, width - 2, "  ").map((l) => `  ${l}`);
  return [`${lead} ${ways.length === 2 ? "two" : ways.length} ways, and which one is your choice`, ...ways.flatMap((w) => [...does(w.reason), `    ${forPerson(w.command!)}`])];
}

/** The first line of `gw show`: where the play is and what it needs, in plain words. */
export function showHeadline(play: PlayState, width = termWidth(), replan?: GateReplan | null, run?: Pick<RunInspection, "state">, needs?: string | null): string {
  const ref = refString(play);
  const s = statusSummary(play, replan, needs);
  const title = stageDef(play.stage, play.deliverable).title;
  const text: Record<PlayState["status"], string> = {
    manual: `${ref} needs you: ${s || `${title} stopped`}`,
    blocked: `${ref} is blocked: ${s || title}`,
    waiting_human: `${ref} is waiting on you: ${s}`,
    gate: `${ref} is ${statusLabel(play)}: ${s}`,
    running: run?.state === "stale" ? `${ref} stopped partway through ${title}: nothing is running it` : `${ref} is running ${title}`,
    ready: `${ref} is ready to run ${title}`,
    done: `${ref} is done`,
    stopped: `${ref} was stopped${s ? `: ${s}` : ""}`,
    retired: `${ref} is retired`,
  };
  return truncate(text[play.status], width);
}

/** One `gw logs` event summarised to a line's worth of text. */
export function eventSummary(e: PlayEvent): string {
  const d = e.data as Record<string, unknown>;
  switch (e.type) {
    case "agent.tool":
      return `${String(d.name ?? "")} ${toolTarget(d.input) ?? ""}`.trim();
    case "agent.text":
      return String(d.text ?? "");
    case "stage.ended": {
      const errors = Array.isArray(d.errors) ? (d.errors as unknown[]).map(String) : [];
      return `${String(d.outcome ?? "ended")}${errors.length ? `: ${errors[0]}${errors.length > 1 ? ` (+${errors.length - 1} more)` : ""}` : ""}`;
    }
    case "status.changed":
      return `${String(d.from ?? "?")} → ${String(d.to ?? "?")}${d.message ? `: ${String(d.message)}` : ""}`;
    case "clay.call": {
      const args = Array.isArray(d.args) ? (d.args as unknown[]).map(String).join(" ") : "";
      const exit = typeof d.exitCode === "number" && d.exitCode !== 0 ? ` (exit ${d.exitCode})` : "";
      return `clay ${args}${exit}`;
    }
    case "gate.decided":
      return `${String(d.decision ?? "decided")} Gate ${String(d.gate ?? "?")}${d.comment ? `: ${quotedSaid(String(d.comment))}` : ""}`;
    default:
      return JSON.stringify(e.data);
  }
}

/** The full error text an error event carries, for the wrapped block under its line. */
function eventError(e: PlayEvent): string[] {
  const d = e.data as Record<string, unknown>;
  if (e.type === "stage.ended" && Array.isArray(d.errors)) return (d.errors as unknown[]).map(String);
  if (e.type === "status.changed" && d.message) return [String(d.message)];
  if (e.type === "clay.call") return [d.denied, d.stderr, d.error].filter((x) => typeof x === "string" && x) as string[];
  if (e.type === "agent.result") return [String(d.error ?? d.message ?? JSON.stringify(d))];
  return [];
}

/**
 * `gw logs` text: one line per event that fits the width (date-time, stage, type, a summary), and under an
 * error event its full text, wrapped, so errors are never cut.
 */
export function logEventLines(e: PlayEvent, width = termWidth()): string[] {
  const ts = e.ts.slice(0, 19).replace("T", " ");
  const head = `${ts} ${(e.stage ?? "").padEnd(9)} ${e.type.padEnd(14)} `;
  const line = `${dim(ts)} ${(e.stage ?? "").padEnd(9)} ${e.type.padEnd(14)} ${truncate(eventSummary(e), Math.max(10, width - head.length))}`;
  if (!isErrorEvent(e)) return [line];
  return [line, ...eventError(e).flatMap((t) => wrap(t, width, "    ").map((l) => red(l)))];
}
