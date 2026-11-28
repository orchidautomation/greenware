import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createRunner } from "../runner/index.ts";
import { renderStagePrompt } from "../runner/prompt.ts";
import { agentSettings, stageAgent } from "./agents.ts";
import { prepareStageContext } from "./context.ts";
import type { Runner, StageContext } from "../runner/types.ts";
import { clientDir, ensureShim, type Factory, FactoryError } from "./factory.ts";
export { ensureShim } from "./factory.ts";
import { nowIso, readJson } from "./fsutil.ts";
import { nextStage, PIPELINE, stageDef } from "./pipeline.ts";
import { appendEvent, listPlays, loadPlay, type PlayRef, playDir, readEvents, refString, savePlay, setStatus } from "./play.ts";
import { loadQuestions, openQuestions, syncQuestionsMd } from "./questions.ts";
import { Breakdown, Contract, type Outcome, type PlayState, type StageId } from "./schemas.ts";
import { audiencesUnavailable, planSuppressionLists, validateStage } from "./validate.ts";
import { applyVerification, postBuildChecks, readAudit, runPublish, snapshotOf } from "./checks.ts";
import { loadRequirements, renderRequirementsFiles, requirementsSummary } from "./requirements.ts";
import { isGateApproved, applyAutoApprove, pendingRulings } from "./gates.ts";
import { writeAtomic } from "./fsutil.ts";

export function stageEnv(f: Factory, play: PlayState): Record<string, string> {
  const bin = ensureShim(f);
  return {
    GW_HOME: f.root,
    GW_PLAY: refString(play),
    GW_STAGE: play.stage,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
  };
}

function lastAttempt(play: PlayState) {
  return [...play.attempts].reverse().find((a) => a.stage === play.stage);
}

function finishAttempt(f: Factory, ref: PlayRef, outcome: Outcome, errors: string[], sessionId?: string): PlayState {
  const play = loadPlay(f, ref);
  const attempts = [...play.attempts];
  const i = attempts.map((a) => a.stage).lastIndexOf(play.stage);
  if (i >= 0) attempts[i] = { ...attempts[i]!, endedAt: nowIso(), outcome, errors, sessionId: sessionId ?? attempts[i]!.sessionId };
  appendEvent(f, ref, "stage.ended", { outcome, errors }, play.stage);
  return savePlay(f, { ...play, attempts });
}

/** Move to the next stage; gates and unimplemented stages stop the play with a clear status. */
function moveOn(f: Factory, play: PlayState): PlayState {
  const next = nextStage(play.stage);
  if (!next) return setStatus(f, play, "done");
  const moved = savePlay(f, { ...play, stage: next });
  const def = stageDef(next);
  if (def.gate === "A") {
    const dir = playDir(f, moved);
    const { needsRuling: ruling, blocked } = pendingRulings(f, moved);
    const reqs = loadRequirements(dir);
    const summary = reqs ? ` · requirements: ${requirementsSummary(reqs)}` : "";
    const message = blocked.length
      ? `Gate A: ${blocked.length} blocked requirement${blocked.length === 1 ? "" : "s"} (${blocked.map((r) => r.key).join(", ")}): approve with --comment "<rulings>" or reject${summary}`
      : ruling
        ? `Gate A: the planner needs a ruling (needs-ruling.md): approve with --comment "<rulings>" or reject${summary}`
        : `Gate A: review spec, contract and plan, then approve or reject${summary}`;
    const gated = setStatus(f, moved, "gate", message);
    if (blocked.length) return gated; // a blocked requirement always needs a person, even with --approve
    return applyAutoApprove(f, moved) ? loadPlay(f, moved) : gated;
  }
  if (def.gate === "B") {
    const accepted = moved.accepted?.length ? ` · ${moved.accepted.length} finding${moved.accepted.length === 1 ? "" : "s"} accepted by a person` : "";
    return setStatus(f, moved, "gate", `${gateBMessage(f, moved)}${accepted}`);
  }
  if (!def.implemented) return setStatus(f, moved, "blocked", `${def.title} is not implemented yet`);
  return setStatus(f, moved, "ready");
}

function gateBMessage(f: Factory, play: PlayState): string {
  const snap = snapshotOf(f, play);
  let unverified = 0;
  try {
    unverified = readJson(join(playDir(f, play), "contract.json"), Contract).assertions.filter((a) => a.status === "unverified").length;
  } catch {
    /* contract shape is validated elsewhere */
  }
  return `Gate B: approve publishing ${snap?.workflowId ?? "the workflow"} at snapshot ${snap?.snapshotId ?? "?"}${unverified ? ` · ${unverified} assertion${unverified === 1 ? "" : "s"} unverified` : ""}`;
}

/** Send the play back to Build with a fix list, or stop for a human once the loop budget is spent. */
function loopToBuild(f: Factory, play: PlayState, from: "verify" | "audit", fixes: string[], ruling?: string): PlayState {
  const loops = play.buildLoops + 1;
  const dir = playDir(f, play);
  const ruled = ruling ? `\n\n${ruling}` : "";
  writeAtomic(join(dir, "feedback", `${from}-${loops}.md`), `# ${from === "verify" ? "Verify" : "Audit"} findings (loop ${loops})\n\nFix every item in the draft workflow, read each node back, then stop.${ruled}\n\n${fixes.map((x) => `- ${x}`).join("\n")}\n`);
  if (loops >= f.config.maxBuildLoops) {
    return setStatus(f, savePlay(f, { ...play, buildLoops: loops }), "manual", `${loops} build loops without passing ${from}: ${fixes[0] ?? ""}`);
  }
  const back = savePlay(f, { ...play, buildLoops: loops, stage: "build" });
  return setStatus(f, back, "ready", `Back to Build: ${fixes.length} ${from} finding${fixes.length === 1 ? "" : "s"} to fix`);
}

/** Stage-specific consequences of a valid stage result. */
function afterSuccess(f: Factory, play: PlayState): PlayState {
  const dir = playDir(f, play);
  if (play.stage === "decompose") {
    const b = readJson(join(dir, "breakdown.json"), Breakdown);
    play = savePlay(f, { ...play, blueprint: b.blueprint });
    if (b.requestType !== "workflow") {
      return setStatus(
        f,
        play,
        "manual",
        `This reads as a ${b.requestType.replace(/_/g, " ")}, not a workflow. Rephrase the idea or run it outside the factory.`,
      );
    }
  }
  if (play.stage === "clarify") {
    syncQuestionsMd(f, play);
    play = savePlay(f, { ...play, clarifyRounds: play.clarifyRounds + 1 });
    const open = openQuestions(loadQuestions(f, play));
    if (open.length > 0) {
      return setStatus(f, play, "waiting_human", `${open.length} question${open.length === 1 ? "" : "s"} waiting for you`);
    }
  }
  if (play.stage === "research") renderRequirementsFiles(dir);
  if (play.stage === "build") {
    const snap = snapshotOf(f, play);
    play = savePlay(f, { ...play, spend: { ...play.spend, estimatedCredits: snap?.estimatedCredits?.data ?? null } });
  }
  if (play.stage === "verify") {
    const v = applyVerification(f, play);
    const human = v.failed.filter((x) => x.needsHuman);
    if (human.length) return setStatus(f, play, "manual", `Needs a human: ${human.map((x) => `${x.id}: ${x.fix ?? x.evidence}`).join(" · ").slice(0, 400)}`);
    if (v.failed.length) return loopToBuild(f, play, "verify", v.failed.map((x) => `${x.id}: ${x.fix ?? x.evidence}`));
  }
  if (play.stage === "verify" && play.goLive === "applying") {
    // Go-live read-back passed: Audit already passed on the test-mode draft, so go straight to Gate B.
    return moveOn(f, savePlay(f, { ...play, stage: "audit", goLive: "done" }));
  }
  if (play.stage === "audit") {
    const a = readAudit(f, play);
    const human = a.findings.filter((x) => x.severity === "needs_human");
    if (human.length) return setStatus(f, play, "manual", `Needs a human: ${human.map((x) => `[${x.area}] ${x.finding}`).join(" · ").slice(0, 400)}`);
    if (a.verdict === "changes_requested") {
      const blockers = a.findings.filter((x) => x.severity === "blocker");
      return loopToBuild(f, play, "audit", (blockers.length ? blockers : a.findings).map((x) => `[${x.area}] ${x.finding}${x.fix ? ` → ${x.fix}` : ""}`));
    }
    return afterAuditPassed(f, play);
  }
  if (play.stage === "plan") return awaitSuppressionLists(f, play) ?? moveOn(f, play);
  return moveOn(f, play);
}

/**
 * Without Audiences, a plan applies factory suppression lists. One the client hasn't saved is for a person
 * to supply, not for the planner to retry: the play waits, naming each `gw client suppression` command, and
 * goes on to Gate A once they all exist (no re-plan). Null when nothing is missing.
 */
function awaitSuppressionLists(f: Factory, play: PlayState): PlayState | null {
  const dir = playDir(f, play);
  if (!audiencesUnavailable(dir) || !existsSync(join(dir, "plan.md"))) return null;
  const saved = join(clientDir(f, play.client), "suppression");
  const missing = planSuppressionLists(readFileSync(join(dir, "plan.md"), "utf8")).filter((n) => !existsSync(join(saved, `${n}.csv`)));
  if (!missing.length) return null;
  return setStatus(
    f,
    play,
    "waiting_human",
    `The plan needs ${missing.length} suppression list${missing.length === 1 ? "" : "s"} ${play.client} hasn't saved: ${missing.map((n) => `gw client suppression ${play.client} ${n} --csv <file>`).join(" · ")}`.slice(0, 600),
  );
}

/**
 * After a suppression list is saved: each play of this client that waited on lists is checked again, and
 * goes on to Gate A once every list exists (no re-plan); otherwise it keeps waiting with what's left.
 */
export function releasePlaysWaitingOnLists(f: Factory, clientId: string): PlayState[] {
  return listPlays(f, clientId)
    .filter((p) => p.stage === "plan" && p.status === "waiting_human" && lastAttempt(p)?.outcome === "success")
    .map((p) => awaitSuppressionLists(f, p) ?? moveOn(f, p));
}

/** The plan's go-live edits, if it declared any (golive.md, written at Plan and approved at Gate A). */
export const GOLIVE = "golive.md";

/**
 * Audit passed (or a person accepted its findings). If the plan declared go-live edits that haven't been
 * applied, send Build back once to apply exactly those (not counted as a build loop); otherwise Gate B.
 */
function afterAuditPassed(f: Factory, play: PlayState): PlayState {
  const golive = join(playDir(f, play), GOLIVE);
  if (play.goLive !== "done" && existsSync(golive)) {
    writeAtomic(
      join(playDir(f, play), "feedback", `golive-${Date.now()}.md`),
      `# Go-live pass\n\nApply exactly the edits in golive.md to the draft, and nothing else. Read back every node you change.\n\n${readFileSync(golive, "utf8")}\n`,
    );
    const back = savePlay(f, { ...play, stage: "build", goLive: "applying" });
    return setStatus(f, back, "ready", "Go-live pass: applying golive.md before Gate B");
  }
  return moveOn(f, play);
}

/**
 * A person accepts the findings a Verify or Audit stage stopped on (`gw accept`): recorded in their name,
 * shown at Gate B, and the play continues (Verify → Audit; Audit → go-live pass or Gate B).
 */
export function acceptFindings(f: Factory, ref: PlayRef, d: { comment: string; by?: string }): PlayState {
  const play = loadPlay(f, ref);
  if (play.status !== "manual" || (play.stage !== "verify" && play.stage !== "audit")) {
    throw new FactoryError(`${refString(play)} is ${play.stage} · ${play.status}; accept applies to a play that Verify or Audit stopped for a human`);
  }
  if (!d.comment.trim()) throw new FactoryError("Accepting findings needs a comment: what you accept and why.");
  const by = d.by ?? process.env.USER ?? "human";
  writeAtomic(
    join(playDir(f, play), "feedback", `accepted-${play.stage}-${Date.now()}.md`),
    `# Accepted at ${play.stage} by ${by}, ${nowIso()}\n\nStopped on: ${play.statusMessage ?? "(no message)"}\n\n${d.comment.trim()}\n`,
  );
  appendEvent(f, ref, "note", { accepted: { stage: play.stage, by, comment: d.comment.trim(), stoppedOn: play.statusMessage ?? null } }, play.stage);
  const cleared = savePlay(f, { ...play, accepted: [...(play.accepted ?? []), `${play.stage}: ${d.comment.trim()}`] });
  // The person rules on what the play stopped on (the needs-a-human items). Defects the stage could fix
  // itself still go back to Build, with the ruling beside them; accepting never waves them through.
  const ruling = `A person ruled on what ${stageDef(play.stage).title} stopped on (${by}): ${d.comment.trim()}`;
  if (play.stage === "verify") {
    const fixable = applyVerification(f, play).failed.filter((x) => !x.needsHuman);
    if (fixable.length) return loopToBuild(f, cleared, "verify", fixable.map((x) => `${x.id}: ${x.fix ?? x.evidence}`), ruling);
    return moveOn(f, cleared);
  }
  const a = readAudit(f, play);
  const blockers = a.findings.filter((x) => x.severity === "blocker");
  if (a.verdict === "changes_requested" && blockers.length) {
    return loopToBuild(f, cleared, "audit", blockers.map((x) => `[${x.area}] ${x.finding}${x.fix ? ` → ${x.fix}` : ""}`), ruling);
  }
  return afterAuditPassed(f, cleared);
}

/** A deterministic engine stage (no agent). */
function runSystemStage(f: Factory, ref: PlayRef): PlayState {
  let play = loadPlay(f, ref);
  if (play.stage === "publish") {
    play = setStatus(f, play, "running", "Publishing the approved snapshot");
    const r = runPublish(f, play);
    if (!r.ok) return setStatus(f, loadPlay(f, ref), "blocked", `Publish: ${r.error}`);
    appendEvent(f, ref, "note", { published: true, version: r.versionNumber }, "publish");
    return moveOn(f, loadPlay(f, ref));
  }
  return setStatus(f, play, "blocked", `${stageDef(play.stage).title} has no system handler`);
}

/** Trailing consecutive flawed attempts of the current stage (its retry budget for this visit). */
function trailingFlawed(play: PlayState): number {
  let n = 0;
  for (let i = play.attempts.length - 1; i >= 0; i--) {
    const a = play.attempts[i]!;
    if (a.stage !== play.stage || a.outcome !== "flawed") break;
    n++;
  }
  return n;
}

export interface RunStageOptions {
  runner?: Runner;
  onEvent?: StageContext["onEvent"];
}

/** Run the current stage once (one attempt) and apply the transition. */
export async function runCurrentStage(f: Factory, ref: PlayRef, opts: RunStageOptions = {}): Promise<PlayState> {
  let play = loadPlay(f, ref);
  const def = stageDef(play.stage);
  if (def.gate) return setStatus(f, play, "gate", `Gate ${def.gate}: waiting for approval`);
  if (!def.implemented) return setStatus(f, play, "blocked", `${def.title} is not implemented yet`);
  // Everything after Gate A runs only on an engine-signed approval of the unchanged spec, contract and plan.
  const order = PIPELINE.map((p) => p.id);
  if (order.indexOf(play.stage) > order.indexOf("gate_a") && !isGateApproved(f, ref, "A")) {
    return setStatus(f, play, "blocked", "Gate A approval is missing or the approved spec, contract or plan changed since; review and approve again");
  }
  if (def.system) return runSystemStage(f, ref);

  const prior = play.attempts.filter((a) => a.stage === play.stage);
  const attempt = prior.length + 1;
  const previousErrors = prior.at(-1)?.outcome === "flawed" ? (prior.at(-1)?.errors ?? []) : [];
  const runner = opts.runner ?? createRunner(f);

  play = savePlay(f, {
    ...play,
    attempts: [...play.attempts, { stage: play.stage, attempt, startedAt: nowIso(), errors: [], runner: runner.name }],
  });
  play = setStatus(f, play, "running", `${def.title} (attempt ${attempt})`);
  appendEvent(f, ref, "stage.started", { attempt, runner: runner.name }, play.stage);

  const dirs = prepareStageContext(f, play, { includeGold: play.stage === "verify" });
  const settings = agentSettings(f, stageAgent(play.stage));
  const ctx: StageContext = {
    factory: f,
    play,
    stage: play.stage,
    dir: playDir(f, play),
    attempt,
    previousErrors,
    prompt: renderStagePrompt(f, play, play.stage, previousErrors, dirs),
    model: settings.model.value,
    effort: settings.effort.value,
    env: stageEnv(f, play),
    // Everything readable is inside the play folder (.greenware/context), so no extra directories.
    readDirs: [],
    onEvent: (type, data) => {
      appendEvent(f, ref, type, data, play.stage);
      opts.onEvent?.(type, data);
    },
    setAttention: (message) => {
      const cur = loadPlay(f, ref);
      savePlay(f, { ...cur, attention: message ?? undefined });
      appendEvent(f, ref, "note", { attention: message }, cur.stage);
    },
    updateHerdr: (patch) => {
      const cur = loadPlay(f, ref);
      savePlay(f, { ...cur, herdr: { ...cur.herdr, ...patch } });
    },
  };

  const result = await runner.runStage(ctx);
  play = loadPlay(f, ref);
  if (play.attention) play = savePlay(f, { ...play, attention: undefined });
  if (!result.ok) {
    play = finishAttempt(f, ref, "blocked", [result.error ?? "runner failed"], result.sessionId);
    return setStatus(f, play, "blocked", `${def.title}: ${result.error ?? "runner failed"}`);
  }

  let errors = validateStage(play.stage, ctx.dir, f.config);
  if (!errors.length && play.stage === "build") {
    const started = play.attempts.at(-1)?.startedAt ?? nowIso();
    errors = postBuildChecks(f, play, started);
  }
  if (errors.length) {
    play = finishAttempt(f, ref, "flawed", errors, result.sessionId);
    const flawed = trailingFlawed(loadPlay(f, ref));
    if (flawed < f.config.maxStageAttempts) {
      appendEvent(f, ref, "stage.retry", { attempt: attempt + 1, errors }, play.stage);
      return setStatus(f, play, "ready", `${def.title} output failed validation; retrying with the errors`);
    }
    return setStatus(f, play, "manual", `${def.title} failed validation ${flawed} times: ${errors[0]}`);
  }

  const outcome: Outcome = play.stage === "clarify" && openQuestions(loadQuestions(f, play)).length ? "needs_clarification" : "success";
  play = finishAttempt(f, ref, outcome, [], result.sessionId);
  return afterSuccess(f, play);
}

/**
 * Make a blocked or manual play ready to re-run with a fresh retry and build-loop budget.
 * `from` restarts at an earlier agent stage (never before a gate the play has already passed).
 */
export function resetForRetry(f: Factory, ref: PlayRef, from?: StageId): PlayState {
  const play = loadPlay(f, ref);
  if (play.status === "stopped" && !from) return resumeStopped(f, play);
  if (play.status !== "blocked" && play.status !== "manual" && play.status !== "stopped") {
    throw new FactoryError(`${refString(play)} is ${play.status}; only blocked, manual or stopped plays can be retried.`);
  }
  let stage = play.stage;
  if (from) {
    const order = PIPELINE.map((p) => p.id);
    const target = order.indexOf(from);
    const lastGate = Math.max(...PIPELINE.map((p, i) => (p.gate && i < order.indexOf(play.stage) ? i : -1)));
    if (target < 0 || target > order.indexOf(play.stage)) throw new FactoryError(`--from must be ${play.stage} or an earlier stage`);
    if (target <= lastGate) throw new FactoryError(`--from ${from} would undo an approved gate; reject at the gate instead`);
    if (stageDef(from).gate || stageDef(from).system) throw new FactoryError(`--from must be an agent stage`);
    stage = from;
  }
  const kept = play.attempts.filter((a) => a.stage !== stage || a.outcome === "success");
  return setStatus(f, { ...play, stage, attempts: kept, buildLoops: 0 }, "ready", `Retrying ${stageDef(stage).title}`);
}

/** Resume a clarify stage whose questions have all been answered: move on without re-running it. */
function resumeAnsweredClarify(f: Factory, play: PlayState): PlayState | null {
  if (play.stage !== "clarify") return null;
  if (lastAttempt(play)?.outcome !== "needs_clarification") return null;
  if (openQuestions(loadQuestions(f, play)).length) return null;
  return moveOn(f, play);
}

/** Advance a play until it needs a human, finishes, or hits a stop. */
export async function advance(f: Factory, ref: PlayRef, opts: RunStageOptions & { maxSteps?: number } = {}): Promise<PlayState> {
  let play = loadPlay(f, ref);
  for (let step = 0; step < (opts.maxSteps ?? 20); step++) {
    if (play.status !== "ready") return play;
    const resumed = resumeAnsweredClarify(f, play);
    play = resumed ?? (await runCurrentStage(f, ref, opts));
  }
  return play;
}

/**
 * Stop a play (`gw stop`): it leaves the board's active set and no driver advances it until `gw retry`.
 * Refused while a stage agent is running, so the agent's result can't overwrite the stop.
 */
export function stopPlay(f: Factory, ref: PlayRef, d: { comment: string; by?: string }): PlayState {
  const play = loadPlay(f, ref);
  if (play.status === "done" || play.status === "stopped") throw new FactoryError(`${refString(play)} is already ${play.status}.`);
  if (play.status === "running") {
    throw new FactoryError(`${refString(play)} is running ${stageDef(play.stage).title}; stop it when the stage finishes (or close its pane first).`);
  }
  if (!d.comment.trim()) throw new FactoryError("Stopping a play needs a comment: why.");
  const by = d.by ?? process.env.USER ?? "human";
  appendEvent(f, ref, "note", { stopped: { by, comment: d.comment.trim(), from: play.status, message: play.statusMessage ?? null } }, play.stage);
  // Stopping withdraws a standing "approve the replan" (--approve): a later retry must not approve a plan unseen.
  return setStatus(f, savePlay(f, { ...play, autoApprove: undefined }), "stopped", `Stopped by ${by}: ${d.comment.trim()}`);
}

/** Put a stopped play back exactly where it was (waiting on questions, at a gate, ready, blocked …). */
function resumeStopped(f: Factory, play: PlayState): PlayState {
  const stop = readEvents(f, play)
    .filter((e) => e.type === "note" && (e.data as { stopped?: unknown }).stopped)
    .at(-1)?.data.stopped as { from?: PlayState["status"]; message?: string | null } | undefined;
  const from = stop?.from && stop.from !== "running" && stop.from !== "stopped" ? stop.from : "ready";
  return setStatus(f, play, from, stop?.message ?? `Resumed ${stageDef(play.stage).title}`);
}
