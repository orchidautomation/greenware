import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { VERSION } from "../version.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { requireReadable } from "./fsutil.ts";
import { gateAArtifactProblem, gateAEnded, listedAfterGateA } from "./gates.ts";
import { auditProblem } from "./audited.ts";
import { neverTurnsOn } from "./gate-steps.ts";
import { type GoLiveEdit, goLiveEdits, runModeSetBy } from "./golive.ts";
import { inspectRun } from "./lease.ts";
import { newPlanCommand, switchesOf } from "./made-guard.ts";
import { approvalGone, nextStep, publishWaits } from "./next.ts";
import { gateBNeeds, liveValuesNeed } from "./owed.ts";
import { stageDef } from "./pipeline.ts";
import { assertionsWithoutPathNode, goLiveNeedsReplan } from "./upgrade.ts";
import { type PlayRef, playDir, readEvents, refString } from "./play.ts";
import type { PlayState, StageId } from "./schemas.ts";
import { loadPrereqs, loadSetup, requireSetup, uncheckedWords } from "./setup.ts";
import { recordProblem } from "./snapshot.ts";
import { primitiveNodes } from "./standard-constraints.ts";

/**
 * A play waiting at a gate that the gate's approval would refuse on its artifacts alone: typically a play planned
 * under an older gw whose checks have since tightened (ORCHID-565). Only a replan fixes it, so views lead with the
 * rejection instead of asking the person to review something they can't approve.
 */
export interface GateReplan {
  gate: "A" | "B";
  /** The failing checks, as the approval words them. */
  checks: string[];
  /** The stage the rejection sends the play back to. */
  to: "spec" | "plan";
  /** The gw version the stage that wrote the failing artifacts ran under, when on record and not this one. */
  plannedUnder: string | null;
  /** True when that stage ran before gw recorded its version on every stage (so it predates this gw too). */
  olderUnknown: boolean;
  /** The exact command; `<their …>` is the person's words. */
  command: string;
  /** A record gw signed was edited, damaged or lost: putting it back settles it too, and the check says so. */
  undo?: true;
}

/**
 * The replan a play at a gate needs before it can be approved, or null when the gate can be decided as it stands.
 * Gate A: the approval's artifact checks (gateAArtifactProblem, the same function `gw approve` runs). Gate B: the
 * Gate A approval behind it still counts (gateAEnded) and, for workflows, the plan compares
 * with no list (listedAfterGateA), golive.md reads as edits Publish can apply and its run mode opens the live-run check;
 * Gate B's approval refuses all four. Read-only.
 */
export function gateReplan(f: Factory, play: PlayState): GateReplan | null {
  if (play.status !== "gate") return null;
  const ref = refString(play);
  if (play.stage === "gate_a") {
    // Spec writes contract.json (segment.json for a segment, search.json for a search): without it no stage has planned this play, so there's nothing a version made stale
    // (the same test next.ts applies before naming missing gold data). Approval still refuses it on its own terms.
    if (!existsSync(join(playDir(f, play), play.deliverable === "segment" ? "segment.json" : play.deliverable === "one_off_search" ? "search.json" : "contract.json"))) return null;
    const problem = gateAArtifactProblem(f, play, play);
    if (!problem) return null;
    return { gate: "A", checks: problem.checks, to: problem.to, ...plannedUnder(f, play, problem.to), command: problem.command };
  }
  // Publish stops on a plan that compares with a list, so the approval refuses it too.
  const listed = play.stage === "gate_b" ? listedAfterGateA(f, play, true) : null;
  if (listed) return { gate: "B", checks: listed.errors, to: "plan", ...plannedUnder(f, play, "plan"), command: listed.command };
  if (play.stage === "gate_b" && play.deliverable === "workflow") {
    const edits = goLiveEdits(f, play);
    const shut = neverTurnsOn(f, play);
    if (shut) return { gate: "B", checks: [shut.why], to: "plan", ...plannedUnder(f, play, "plan"), command: `gw reject ${ref} --gate B --to plan --comment "${shut.replan}"` };
    if (typeof edits === "string") return { gate: "B", checks: [edits], to: "plan", ...plannedUnder(f, play, "plan"), command: `gw reject ${ref} --gate B --to plan --comment "rewrite golive.md as edits Publish can apply"` };
  }
  // Last, because the reasons above say more: a file they are about also ends the approval when it was changed since. As at Gate A, not for a play no stage has planned.
  const ended = play.stage === "gate_b" && (existsSync(join(playDir(f, play), "contract.json")) || hadGateA(f, play)) ? gateAEnded(f, play, play) : null;
  if (ended) return { gate: "B", checks: [ended.check], to: play.deliverable === "workflow" ? ended.to ?? "plan" : "spec", plannedUnder: null, olderUnknown: false, command: ended.command, ...(ended.undo ? { undo: true as const } : {}) };
  return null;
}

/**
 * The gw version the artifacts were written under: the latest attempt of the stage the replan goes back to, or a later
 * one (Plan rewrites what Spec wrote). Attempts record `engine` since ORCHID-569; before that the `stage.started`
 * event carries it (since v0.16.0); older plays have neither.
 */
export function plannedUnder(f: Factory, play: PlayState, from: StageId): { plannedUnder: string | null; olderUnknown: boolean } {
  const stages = new Set<StageId>(from === "spec" ? ["spec", "plan"] : ["plan"]);
  // The signed attempt record names it since ORCHID-569; older attempts fall back to their stage.started event.
  const attempt = play.attempts.filter((a) => stages.has(a.stage)).at(-1);
  if (attempt?.engine) return { plannedUnder: attempt.engine === VERSION ? null : attempt.engine, olderUnknown: false };
  let events;
  try {
    events = readEvents(f, play);
  } catch {
    return { plannedUnder: null, olderUnknown: false };
  }
  const started = events.filter((e) => e.type === "stage.started" && e.stage && stages.has(e.stage)).at(-1);
  if (!started) return { plannedUnder: null, olderUnknown: false };
  const engine = typeof started.data.engine === "string" ? started.data.engine : null;
  if (!engine) return { plannedUnder: null, olderUnknown: true };
  return { plannedUnder: engine === VERSION ? null : engine, olderUnknown: false };
}

/** `replan needed (planned under 0.16.2)`: the status words for a play at a gate that needs a replan. */
export function replanSummary(r: Pick<GateReplan, "plannedUnder" | "olderUnknown" | "undo">): string {
  return r.undo ? "a signed file was changed" : r.plannedUnder ? `replan needed (planned under ${r.plannedUnder})` : r.olderUnknown ? "replan needed (planned under an older gw)" : "replan needed";
}

/** Whether a rejection starts that replan. A function's Gate B only sends it back to Build, under a Gate A approval that just ended. */
export const replanByReject = (play: PlayState, r: GateReplan): boolean => r.gate === "A" || play.deliverable === "workflow";

/** Said where a person would otherwise be asked to approve: why they can't, and what to do instead. `press` is that view's way to reject. */
export function replanLines(play: PlayState, r: GateReplan, press: string): string[] {
  const to = stageDef(r.to, play.deliverable).title;
  return [
    `${refString(play)} can't be approved at Gate ${r.gate} as it is: ${replanSummary(r)}.`,
    ...r.checks.slice(0, 3).map((c) => `- ${c}`),
    ...(r.checks.length > 3 ? [`- and ${r.checks.length - 3} more: gw show ${refString(play)}`] : []),
    ...(!replanByReject(play, r) ? [`Rejecting can't fix that: it only goes back to Build. Run: ${r.command}`] : [`${press} and say what to change, or that it should be planned again. It goes back to ${to} with your words, and you review the new version ${r.gate === "A" ? "here" : "at Gate A"}.`]),
  ];
}

/** Where that rejection goes: a native deliverable's gate has the one way back. */
export const replanTo = (play: PlayState, r: GateReplan): string | undefined => (play.deliverable === "workflow" ? r.to : undefined);

/** A play one unreadable file stops gw from showing: in its own folder, or in its client's. Named, never repaired or hidden. */
export interface PlayDamage {
  ref: string;
  client: string;
  id: string;
  /** The file, from the factory's root (`plays/acme/p-01/state.json`); null when the error names none. */
  file: string | null;
  /** The reader's own message, with paths from the factory's root. */
  problem: string;
}

/** The damage behind an error raised while reading a play. `path` is the file, when the caller knows it. */
export function damageFrom(f: Factory, ref: PlayRef, e: unknown, path?: string): PlayDamage {
  const err = (e ?? {}) as { code?: unknown; path?: unknown };
  const local = (s: string) => s.replaceAll(`${f.root}/`, "");
  const message = local(e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").trim();
  const known = path ?? (typeof err.path === "string" ? err.path : undefined);
  const file = known ? local(known) : (/(?:^|[\s"'(])((?:plays|clients)\/[^\s:"',)]*[^\s:"',).])/.exec(message)?.[1] ?? null);
  const said = err.code === "EACCES" || err.code === "EPERM" || /^(EACCES|EPERM|no permission to use)\b/.test(message)
    ? "your user has no permission to read it"
    : message.replace(/\s*(Restore (it|the file) from git(, or move (the play|it) aside)?|Fix it by hand, or restore it from git)\.?$/, "").replace(/\.$/, "");
  return { ref: refString(ref), client: ref.client, id: ref.id, file, problem: file && !said.includes(file) ? `${file}: ${said}` : said };
}

/** Whether Gate A was approved, by its record or, when that file is gone, by the play's history. */
export const hadGateA = (f: Factory, play: PlayState): boolean =>
  existsSync(join(playDir(f, play), "approvals", "A.json")) || readEvents(f, play).some((e) => e.type === "gate.decided" && e.data.gate === "A" && e.data.decision === "approved");

/**
 * Throws when a file every view of the play relies on can't be read. A play still in flight needs its client's client.yaml: without it the client's standards and decisions read as
 * "none", so a view must say the client can't be read, not offer the play's next step.
 */
export function requireFiles(f: Factory, play: PlayState): void {
  // Its history too: a stage writes there, so a play that can't would only fail once it is started.
  requireReadable(join(playDir(f, play), "events.jsonl"));
  if (play.status === "done" || play.status === "retired") return;
  const file = join(clientDir(f, play.client), "client.yaml");
  if (!existsSync(file)) throw new FactoryError(`${file} is missing: the client's folder was renamed, moved or can't be opened`);
  loadClient(f, play.client);
  // What this play has in Clay already: no gate opens and nothing is made without it.
  if (!loadSetup(f, play) && existsSync(join(playDir(f, play), "setup.json")) && hadGateA(f, play)) requireSetup(f, play);
}

/** A play in flight this gw can't take forward as it stands, and the one command that fixes it (`gw recheck`). */
export interface InFlightReplan {
  ref: string;
  /** Where it is, in the board's words: `at Gate A`, `blocked at Verify`. */
  where: string;
  /** `replan needed (planned under 0.16.2)`. */
  summary: string;
  /** The checks it fails, as the refusal words them. */
  checks: string[];
  command: string;
  /** Set when the draft stands and only has to be verified and audited again (audited.ts). */
  reaudit?: true;
  /** Set when no replan is needed, only what the person still owes. */
  todo?: true;
  /** Set when nobody knows whether the workflow holds a value the person gave: not looked for yet, or it can't be. */
  unknown?: true;
  /** Set when the play couldn't be checked because a file of its own or its client's can't be read. */
  damaged?: true;
}

/** A damaged play as `gw recheck` lists it: it wasn't checked, so it is never counted as passing. */
export function uncheckedReplan(d: PlayDamage): InFlightReplan {
  return { ref: d.ref, where: "damaged", summary: "couldn't be checked", checks: [d.problem], command: "gw doctor", damaged: true };
}

/**
 * Every play this gw would refuse to take forward on its artifacts alone: a gate its approval refuses (gateReplan),
 * a play past Gate A whose contract, golive.md or audiences predate what Verify and Publish need, a plan that goes
 * back before Build (planNeverLive), or an approved play Publish stops on what a person still owes (publishWaits) or on an approval that doesn't count (approvalGone). What
 * `gw recheck` reports, and what `gw update` runs from the new code once it has replaced the old (ORCHID-569).
 * Read-only: it never migrates or rewrites a play. One that can't be read is listed as such; the rest are still checked.
 */
export function inFlightReplans(f: Factory, plays: PlayState[]): InFlightReplan[] {
  return plays.flatMap((play) => {
    try {
      return inFlightReplan(f, play);
    } catch (e) {
      return [uncheckedReplan(damageFrom(f, play, e))];
    }
  });
}

function inFlightReplan(f: Factory, play: PlayState): InFlightReplan[] {
  const ref = refString(play);
  if (play.status === "done") {
    const need = liveValuesNeed(f, play);
    return need ? [{ ref, where: "published", summary: need.summary, checks: [need.problem], command: need.command, todo: true, ...(need.unknown ? { unknown: true as const } : {}) }] : [];
  }
  if (play.status === "retired") return [];
  requireFiles(f, play);
  const where = play.status === "gate" ? `at Gate ${play.stage === "gate_b" ? "B" : "A"}` : `${play.status} at ${stageDef(play.stage, play.deliverable).title}`;
  const gate = gateReplan(f, play);
  if (gate) {
    return [{ ref, where, summary: replanSummary(gate), checks: gate.checks, command: gate.command, ...(gate.undo ? { todo: true as const } : {}) }];
  }
  const audit = play.stage === "gate_b" && play.status === "gate" ? auditProblem(f, play) : null;
  if (audit) return [{ ref, where, summary: play.deliverable !== "workflow" ? "needs Build and Verify again" : `needs ${audit.to === "build" ? "Build, " : ""}Verify and Audit again`, checks: [audit.why], command: audit.command, reaudit: true }];
  const noPathNode = assertionsWithoutPathNode(f, play);
  if (noPathNode) {
    return [{ ref, where, summary: "replan needed (specced before v0.10.0)", checks: [`contract.json names no pathNode for ${noPathNode.join(", ")}`], command: `gw reopen ${ref} --gate A --comment "<why>"` }];
  }
  const golive = goLiveNeedsReplan(f, play);
  if (golive) return [{ ref, where, summary: "replan needed (planned before v0.15.0)", checks: [golive], command: `gw reopen ${ref} --gate A --comment "rewrite golive.md as edits"` }];
  // A running stage finishes, and a stopped play goes nowhere by itself.
  const listed = play.status === "running" || play.status === "stopped" ? null : listedAfterGateA(f, play, true);
  if (listed) return [{ ref, where, summary: replanSummary(plannedUnder(f, play, "plan")), checks: listed.errors, command: listed.command }];
  // What runs right now is told by its own checks; one whose process is gone is picked up like the others.
  if (play.status === "running" && inspectRun(f, play).state !== "stale") return [];
  const never = planNeverLive(f, play);
  if (never) return [{ ref, where, summary: replanSummary(plannedUnder(f, play, "plan")), checks: [`${never}. It goes back to Plan by itself before Build starts, with your earlier answers, and you approve the new plan at Gate A`], command: nextStep(f, play).command ?? `gw show ${ref}` }];
  const again = play.stage === "build" && play.status === "manual" ? newPlanCommand(ref, play.attempts.at(-1)?.errors ?? []) : null;
  if (again) return [{ ref, where, summary: replanSummary(plannedUnder(f, play, "plan")), checks: [play.statusMessage ?? "Build can't finish on this plan"], command: again }];
  const needs = gateBNeeds(f, play);
  const unchecked = play.stage === "gate_b" && play.status === "gate" ? uncheckedWords(f, play) : null;
  if (needs) return [{ ref, where, summary: "can't be approved yet", checks: [needs.problem, ...(unchecked && !recordProblem(f, play) ? [unchecked] : [])], command: needs.command, todo: true }];
  if (unchecked) return [{ ref, where, summary: "not checked yet", checks: [unchecked], command: `gw show ${ref}`, todo: true, unknown: true }];
  const gone = approvalGone(f, play);
  if (gone) return [{ ref, where, summary: "can't publish on this approval", checks: [gone.problem], command: gone.command, todo: true }];
  const owed = publishWaits(f, play);
  if (owed) return [{ ref, where, summary: owed.record ? "still needs you before it publishes" : "needs one more build before it publishes", checks: [owed.problem], command: owed.record ?? owed.rebuild ?? `gw retry ${ref}`, todo: true }];
  return [];
}

/** What the plan does that today's Build puts behind a live-run check, in words; empty when its own files don't show any. */
function plannedWrites(dir: string): string[] {
  const plan = join(dir, "plan.md");
  const types = existsSync(plan) ? primitiveNodes(readFileSync(plan, "utf8")).map((n) => /^\W*(write to audiences|rep task|message)\b/i.exec(n.text)?.[1]?.toLowerCase()) : [];
  return [
    ...(loadPrereqs(dir)?.fields.length || types.includes("write to audiences") ? ["writes to Audiences"] : []),
    ...(types.includes("rep task") ? ["creates rep tasks"] : []),
    ...(types.includes("message") ? ["sends messages"] : []),
  ];
}

/** Whether an edit may be what switches a write on: any but one that plainly only names a place, a person or a time. */
const PLAIN_VALUE = /channel|recipient|e-?mail|url|owner|cron|schedule|timezone/i;
const maySwitch = (e: GoLiveEdit): boolean =>
  switchesOf([e]).length > 0 || runModeSetBy(e).length > 0 || typeof e.to !== "string" || /^(?:live|prod(?:uction)?|on|yes|true|enabled?)$/i.test(e.to.trim()) || !PLAIN_VALUE.test(e.path.join("."));

/**
 * Why no Build can finish on a plan an older gw wrote, or null: it writes or sends, Build holds every such step off until
 * go-live, and golive.md has no edit that turns one on. Build's own check of the draft finds the same (neverLiveErrors,
 * ungatedWrites), but only once a Build is spent. This reads the plan's files alone, so it speaks only where they settle
 * it: a plan with a kill switch, a draft that is already built, and a play that went back once are left to that check.
 */
export function planNeverLive(f: Factory, play: PlayState): string | null {
  if (play.deliverable !== "workflow" || play.stage !== "build" || play.replanned) return null;
  const under = plannedUnder(f, play, "plan");
  if (!under.plannedUnder && !under.olderUnknown) return null;
  if (play.attempts.slice(play.attempts.map((a) => a.stage).lastIndexOf("plan") + 1).some((a) => a.stage === "build" && a.outcome === "success")) return null;
  const dir = playDir(f, play);
  const edits = goLiveEdits(f, play);
  if (typeof edits === "string" || edits.some(maySwitch)) return null;
  const plan = join(dir, "plan.md");
  if (existsSync(plan) && /\bkill[\s_-]?switch/i.test(readFileSync(plan, "utf8"))) return null;
  const does = plannedWrites(dir);
  return does.length ? `the plan ${does.join(" and ")}, and golive.md has no edit that switches that on after Gate B, so no Build can finish on it` : null;
}

/** Said to the person when such a plan goes back, whether before Build or after one. */
export const unsaid = (older: ReturnType<typeof plannedUnder>): string =>
  older.plannedUnder || older.olderUnknown
    ? `This version of Greenware checks how the workflow is switched on after Gate B, and the plan (made with ${older.plannedUnder ?? "an older one"}) didn't say.`
    : "The approved plan didn't say how the workflow is switched on after Gate B.";
