/**
 * What `gw` prints about plays, as text lines and as `--json` objects. Pure reads through src/core; the
 * engine's rules (next step, run state) come from core, never re-derived here.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "../core/factory.ts";
import { isGateApproved, pendingRulings } from "../core/gates.ts";
import { gateCreditWarning, stoppedOn } from "../core/checks.ts";
import { creditEstimate, planEstimate } from "../core/credits.ts";
import { gateBReport, gateReviewFiles, gateReviewLines } from "../core/review.ts";
import { currentRulings } from "../core/rulings.ts";
import { inspectRun, openAttempt, type RunInspection } from "../core/lease.ts";
import { nextStep } from "../core/next.ts";
import { stageDef } from "../core/pipeline.ts";
import { loadReading, type PlayRef, playDir, readEvents, refString } from "../core/play.ts";
import { assumedAnswers, changeAssumed, loadQuestions, openQuestions } from "../core/questions.ts";
import type { PlayEvent, PlayState } from "../core/schemas.ts";

/** Statuses where the play waits on someone; `waitingSince` is when it got there. */
const WAITING = ["waiting_human", "gate", "manual", "blocked", "stopped"];

export const ARTIFACTS = ["breakdown.md", "questions.md", "research.md", "spec.md", "contract.json", "requirements.json", "needs-ruling.md", "segment.json", "segment-count.json", "segment-saved.json", "plan.md", "workflow.mmd", "prereqs.json", "golive.md", "build.json", "snapshot.json", "verification.md", "verification.json", "audit.md", "audit.json", "published.json", "deliverables/README.md"];

/** What a person ruled on, for the snapshot under review; "sentToBuild" findings no later passing run has confirmed yet. */
function rulingsJson(f: Factory, play: PlayState) {
  const r = currentRulings(f, play);
  return { accepted: r.accepted.map((x) => x.text), sentToBuild: r.sent.map((x) => x.text), fixed: r.fixed.map((x) => x.text), otherRulings: r.other };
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

/** When the play reached its current waiting status (the first of the trailing status changes to it). */
export function waitingSince(f: Factory, play: PlayState): string | undefined {
  if (!WAITING.includes(play.status)) return undefined;
  const changes = readEvents(f, play).filter((e) => e.type === "status.changed");
  let since: string | undefined;
  for (let i = changes.length - 1; i >= 0; i--) {
    if (changes[i]!.data.to !== play.status) break;
    since = changes[i]!.ts;
  }
  return since ?? play.updatedAt;
}

/** The run, as JSON: who runs it and since when (live), or why nobody does (stale). */
export function runJson(play: PlayState, r: RunInspection): { state: RunInspection["state"]; pid?: number; host?: string; since?: string; reason: string } {
  const since = r.lease?.startedAt ?? openAttempt(play)?.startedAt;
  return { state: r.state, ...(r.state === "live" && r.lease ? { pid: r.lease.pid, host: r.lease.host } : {}), ...(since && r.state !== "idle" ? { since } : {}), reason: r.reason };
}

/** The text lines for a play's run state (only when something runs it, or should). */
export function runLines(play: PlayState, r: RunInspection): string[] {
  const ref = refString(play);
  if (r.state === "live" && r.lease) return [`run: live · pid ${r.lease.pid} on ${r.lease.host} since ${r.lease.startedAt} (heartbeat ${r.lease.heartbeatAt})`];
  if (r.state === "stale") return [`run: interrupted · ${r.reason} (gw retry ${ref} recovers it)`];
  return [];
}

/** Per-run cost: the draft's data, action and total (a fan-out graph is "at least"), or the plan's figure before Build. */
function credits(f: Factory, play: PlayState) {
  const e = creditEstimate(f, play);
  return {
    /** Data plus action credits per run; null until Build prices the draft, or when either part is unknown. */
    estimated: e?.source === "draft" ? e.total : null,
    data: e?.source === "draft" ? e.data : null,
    action: e?.source === "draft" ? e.action : null,
    /** True when the graph fans out: every figure here is a per-item floor. */
    atLeast: e?.atLeast ?? false,
    /** The person-stated most items one input fans out to (signed into the Gate A approval), and floor × that. */
    maxFanout: e?.maxFanout ?? null,
    worstCase: e?.worstCase ?? null,
    planned: planEstimate(f, play)?.perRun ?? null,
    perMonth: planEstimate(f, play)?.perMonth ?? null,
    spent: Math.round(play.spend.actualCredits * 10) / 10,
    cap: f.config.maxCreditsPerPlay,
  };
}

/** One compact `gw status --json` item. */
export function statusItem(f: Factory, play: PlayState) {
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
    next: nextStep(f, play, r),
  };
}

function lastAttemptJson(play: PlayState) {
  const a = play.attempts.at(-1);
  return a ? { stage: a.stage, attempt: a.attempt, outcome: a.outcome ?? null, errors: a.errors, startedAt: a.startedAt, endedAt: a.endedAt ?? null } : null;
}

/** `gw show --json`. */
export function showJson(f: Factory, play: PlayState) {
  const r = inspectRun(f, play);
  const dir = playDir(f, play);
  const gate = stageDef(play.stage).gate;
  let gateJson: { id: "A" | "B"; approved: boolean; creditWarning: string | null; needsRuling: string | null; blocked: { key: string; need: string; recommendation?: string }[]; review: string[]; summary: string[]; report?: ReturnType<typeof gateBReport> } | undefined;
  if (gate) {
    const pending = gate === "A" ? pendingRulings(f, play) : { needsRuling: null, blocked: [] };
    gateJson = {
      id: gate,
      approved: isGateApproved(f, play, gate),
      creditWarning: gateCreditWarning(f, play, gate),
      needsRuling: pending.needsRuling,
      blocked: pending.blocked.map((b) => ({ key: b.key, need: b.need, ...(b.recommendation ? { recommendation: b.recommendation } : {}) })),
      review: gateReviewFiles(f, play, gate),
      summary: gateReviewLines(f, play, gate).map((l) => l.text),
      ...(gate === "B" ? { report: gateBReport(f, play) } : {}),
    };
  }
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
    reading: loadReading(f, play),
    artifacts: ARTIFACTS.filter((x) => existsSync(join(dir, x))),
    openQuestions: openQuestions(loadQuestions(f, play)).map((q) => q.id),
    assumed: assumedAnswers(loadQuestions(f, play)).map((x) => ({ id: x.id, priority: x.priority, question: x.question, answer: x.answer ?? null, by: x.answeredBy === "agent" ? "agent" : "default", change: changeAssumed(play, x.id) })),
    stoppedOn: stoppedOn(f, play),
    ...rulingsJson(f, play),
    ...(gateJson ? { gate: gateJson } : {}),
    lastAttempt: lastAttemptJson(play),
    run: runJson(play, r),
    credits: credits(f, play),
    buildLoops: play.buildLoops,
    next: nextStep(f, play, r),
  };
}

/** `gw questions --json`. */
export function questionsJson(f: Factory, play: PlayState) {
  const q = loadQuestions(f, play);
  return {
    ref: refString(play),
    reading: loadReading(f, play),
    open: openQuestions(q).map((x) => x.id),
    questions: (q?.questions ?? []).map((x) => ({
      id: x.id,
      priority: x.priority,
      status: x.status,
      question: x.question,
      why: x.why,
      default: x.default,
      answer: x.answer ?? null,
      answeredBy: x.answeredBy ?? null,
    })),
    next: nextStep(f, play),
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
