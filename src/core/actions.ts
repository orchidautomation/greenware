import { userInfo } from "node:os";
import { clayReads, clayx, type ClayCallResult, errorEnvelope, nameNow, notFound, reconcilePending, WorkspaceSharedError } from "../clay/clayx.ts";
import { DESTRUCTIVE_ACTIONS, ownedResources, personActionDenial } from "../clay/actions.ts";
import { classify } from "../clay/classes.ts";
import { type FactoryResource, markResourceRetired, workflowScope } from "../clay/resources.ts";
import { snapshotOf } from "./checks.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { acquireLease, newRunId, PlayBusyError } from "./lease.ts";
import { checkedStart } from "./live-lists.ts";
import { appendEvent, loadPlay, type PlayRef, refString, setStatus } from "./play.ts";
import { saveMilestone } from "./record-git.ts";
import type { ClientConfig } from "./schemas.ts";

export interface PersonActionOptions {
  /** Ids the person acknowledged the factory doesn't own (`gw action --acknowledge-unowned <id>`). */
  acknowledgeUnowned?: readonly string[];
  /** What a person answered yes to at the terminal (`PersonNeeded.shown`). In-process only: no flag sets it. */
  agreed?: string;
  /** Prints what is said without a question. */
  say?: (line: string) => void;
}

/**
 * Whether Clay still serves a workflow: published, or with live trigger assignments. Reads Clay; throws
 * when either answer can't be verified. `consequence` ends the message: what was not done.
 */
function workflowLiveness(f: Factory, ref: PlayRef, client: ClientConfig, id: string, consequence: string): { blocker?: string } {
  const read = { factory: f, client, stage: "human" as const, play: ref, mode: f.config.clay };
  const result = clayx(["workflows", "get", id], read);
  const wf = result.json as { id?: string; publishedSnapshotId?: string | null } | undefined;
  if (result.exitCode !== 0 || wf?.id !== id || wf.publishedSnapshotId === undefined) {
    throw new FactoryError(`Cannot verify publication status for owned workflow ${id}. ${consequence} ${result.stderr.trim()}`);
  }
  if (wf.publishedSnapshotId !== null) return { blocker: `Unpublish workflow ${id} in Clay first: the Clay CLI has no unpublish command. Never delete it as a substitute.` };
  const triggers = clayx(["workflows", "triggers", "list", "--workflow-id", id, "--scope", "live"], read);
  const live = triggers.json as { scope?: string; data?: unknown[] } | undefined;
  if (triggers.exitCode !== 0 || live?.scope !== "live" || !Array.isArray(live.data)) {
    throw new FactoryError(`Cannot verify live trigger assignments for ${id}. ${consequence} ${triggers.stderr.trim()}`);
  }
  return live.data.length ? { blocker: `Remove the live trigger assignments for workflow ${id} in Clay first.` } : {};
}

function failure(args: string[], result: ClayCallResult, exitCode: number, code: string, message: string): ClayCallResult {
  return { ...result, exitCode, stdout: "", stderr: errorEnvelope(code, message), json: undefined, classified: classify(args) };
}

/** One confirmed action, without the play lease (retire holds it for its whole batch). */
function performAction(f: Factory, ref: PlayRef, args: string[], opts: PersonActionOptions & { liveChecked?: true }): ClayCallResult {
  const client = loadClient(f, ref.client);
  const path = classify(args).path;
  const command = path.join(" ");
  const o = { factory: f, client, stage: "human" as const, play: ref, mode: f.config.clay, personConfirmed: true as const, acknowledgedUnowned: opts.acknowledgeUnowned };
  // Only a request the scoping rules accept gets the live checks; clayx denies and records the rest itself.
  if (!personActionDenial(f, ref, path, args, opts.acknowledgeUnowned)) {
    if (DESTRUCTIVE_ACTIONS.has(command) && !opts.liveChecked) {
      const blockers = [...workflowScope(f, client, ref).ids].flatMap((id) => workflowLiveness(f, ref, client, id, "No action was performed.").blocker ?? []);
      if (blockers.length) throw new FactoryError(`${blockers.join(" ")} No action was performed.`);
    }
    args = checkedStart(f, ref, path, args, { acknowledged: opts.acknowledgeUnowned, agreed: opts.agreed, say: opts.say });
    if (command === "audiences fields delete") {
      const id = args[path.length]!;
      const impact = clayx(["audiences", "fields", "segments", id, ...args.slice(path.length + 1)], { ...o, personConfirmed: undefined });
      const body = impact.json as { data?: unknown; segments?: unknown } | undefined;
      const rows = Array.isArray(impact.json) ? impact.json : (body?.data ?? body?.segments);
      if (impact.exitCode !== 0 || !Array.isArray(rows)) {
        throw new FactoryError(`Cannot read which saved audiences use field ${id}, so deleting it could silently rewrite them. No action was performed. ${impact.stderr.trim()}`);
      }
      if (rows.length) {
        const names = rows.slice(0, 5).map((r) => (r as { name?: string; id?: string })?.name ?? (r as { id?: string })?.id ?? "?").join(", ");
        throw new FactoryError(`Field ${id} is used by ${rows.length} saved audience(s) (${names}); Clay would drop its clauses from their filters. Change those audiences in Clay first. No action was performed.`);
      }
    }
  }
  const result = clayx(args, o);
  if (result.exitCode !== 0 || command !== "schedules create") return result;
  // A new Clay schedule starts active: pause it before anyone can rely on it.
  const id = (result.json as { id?: unknown } | undefined)?.id;
  if (typeof id !== "string") {
    return failure(args, result, 2, "validation_error", "Clay created a schedule but returned no id, so it could not be paused or recorded. Find it in Clay and pause it before doing anything else.");
  }
  const pause = clayx(["schedules", "update", id, "--input", '{"status":"paused"}'], o);
  if (pause.exitCode !== 0) {
    return failure(args, result, 2, "validation_error", `Schedule ${id} was created, is recorded for this play, and is still active: pausing it failed (${pause.stderr.trim() || `exit ${pause.exitCode}`}). Pause it in Clay now.`);
  }
  return result;
}

export function runPersonAction(f: Factory, ref: PlayRef, args: string[], confirmed: boolean, opts: PersonActionOptions = {}): ClayCallResult {
  if (process.env.GW_STAGE || process.env.GW_PLAY) throw new FactoryError("Workspace actions must be run by a person outside a stage session.");
  if (!confirmed) throw new FactoryError("Review the play and exact Clay arguments, then pass --confirm before -- to run this action.");
  const lease = acquireLease(f, ref, newRunId());
  if ("busy" in lease) throw new PlayBusyError(ref, lease.busy);
  try {
    if (loadPlay(f, ref).status === "running") throw new FactoryError(`${ref.client}/${ref.id} is running a stage; stop it with gw stop before running a workspace action on it.`);
    return performAction(f, ref, args, opts);
  } finally {
    lease.release();
  }
}

/**
 * `gw retire`: preview, then (with --confirm) clean up every Clay resource the play's registry entries name.
 * Confirming retires the play first, so nothing resumes it while cleanup is half done; rerunning `gw retire
 * --confirm` resumes, skipping entries already retired and treating a resource Clay no longer has as done. Each is shown
 * under the name Clay has for it now, so a person sees what they change; what can't be shown isn't changed.
 */
export function retirePlay(f: Factory, ref: PlayRef, confirm: boolean): string[] {
  if (process.env.GW_STAGE || process.env.GW_PLAY) throw new FactoryError("Retirement must be run by a person outside a stage session.");
  const lease = acquireLease(f, ref, newRunId());
  if ("busy" in lease) throw new PlayBusyError(ref, lease.busy);
  try {
    let play = loadPlay(f, ref);
    const client = loadClient(f, ref.client);
    const read = { factory: f, client, stage: "human" as const, play: ref, mode: f.config.clay };
    const lines: string[] = [];
    const blockers: string[] = [];
    const left: string[] = [];
    for (const { resource: r } of ownedResources(f, ref)) {
      if (!r.pending || r.retiredAt) continue;
      const found = reconcilePending(read, r);
      // Another client's workspace: stop before any other Clay call, preview included. The pending entry stays.
      if (found.state === "refused") throw new WorkspaceSharedError(`${found.result.denied ?? "The client's Clay workspace is shared with another client."} No cleanup was performed.`);
      if (found.state === "adopted") lines.push(`Found ${r.kind} ${found.resource.id} (${r.name}), left by a create that timed out.`);
      else if (found.state === "gone") lines.push(found.older ? `The earlier create of ${r.kind} ${JSON.stringify(r.name)} never finished. ${found.older.map((x) => x.id).join(", ")} of that name was in Clay before it, so it stays as it is.` : `No ${r.kind} named ${JSON.stringify(r.name)} exists in Clay; the earlier create never finished.`);
      else if (found.state === "ambiguous") blockers.push(`Clay holds several ${r.kind} resources named ${JSON.stringify(r.name)} (${found.ids.join(", ")}) after a create timed out. Remove the extras in Clay, keep none or one, then rerun.`);
      else left.push(`Unconfirmed ${r.kind} create${r.name ? ` named ${JSON.stringify(r.name)}` : ""}: ${found.reason}. ${found.ask ? `Nothing was done to it. ${found.ask}` : "Look for it in Clay"}.`);
    }
    const resources = ownedResources(f, ref).filter(({ resource: r }) => !r.pending);
    const snap = snapshotOf(f, ref);
    if (play.status === "done" && play.deliverable === "workflow" && !snap) throw new FactoryError("Cannot verify the signed workflow snapshot for this completed play. No cleanup was performed.");
    if (snap && !resources.some(({ resource: r }) => r.kind === "workflow" && r.id === snap.workflowId)) {
      throw new FactoryError(`Cannot establish ownership of the reviewed workflow ${snap.workflowId} in resources.json. No cleanup was performed.`);
    }
    const writes: Array<{ args: string[]; kind: "audience" | "field" | "signal" | "schedule"; id: string }> = [];
    const clay = clayReads(read);
    const lists = new Map<string, Record<string, unknown>[] | null>();
    const plain = (name: string) => JSON.stringify(name.replace(/\s+/g, " ").slice(0, 80)).slice(1, -1);
    /** ` (Tier)`: its name in Clay. `changes`: this retires it, so it must be read. */
    const called = (r: FactoryResource, changes = false): string => {
      const now = nameNow(clay, r, lists);
      const was = r.name ? `; Greenware recorded it as ${plain(r.name)}` : "";
      if ("name" in now) return now.name === r.name ? ` (${plain(now.name)})` : ` (${plain(now.name)}${was})`;
      if ("gone" in now) return ` (no longer in Clay's list${was})`;
      if (changes) blockers.push(`Greenware couldn't read what Clay calls ${r.kind} ${r.id} now: ${now.unread.replace(/\.$/, "")}. It changes nothing it can't show you, so run gw retire again once that is settled.`);
      return ` (its name in Clay couldn't be read${was})`;
    };
    if (play.status !== "stopped" && play.status !== "done" && play.status !== "retired") blockers.push("Stop this play with gw stop before retiring its resources.");
    const done = resources.filter(({ resource: r }) => r.retiredAt).length;
    if (done) lines.push(`Already retired: ${done} resource(s).`);
    for (const { resource: r, keep } of resources) {
      if (r.retiredAt) continue;
      if (keep) lines.push(`Keep ${r.kind} ${r.id}${called(r)}: ${keep}.`);
      else if (r.kind === "workflow") {
        const { blocker } = workflowLiveness(f, ref, client, r.id, "No cleanup was performed.");
        if (blocker) blockers.push(blocker);
        else lines.push(`Keep unpublished workflow ${r.id}${called(r)}.`);
      } else if (r.kind === "node-group") lines.push(`Keep node group ${r.id}${called(r)} with its workflow ${r.workflowId ?? "(unknown)"}.`);
      else if (r.kind === "alert") lines.push(`Keep alert ${r.id}${called(r)} with its workflow ${r.workflowId ?? "(unknown)"}.`);
      else if (r.kind === "audience") {
        lines.push(`Archive audience ${r.id}${called(r, true)}.`);
        writes.push({ args: ["audiences", "archive", r.id], kind: "audience", id: r.id });
      } else if (r.kind === "field" && (r.entityType === "people" || r.entityType === "companies")) {
        lines.push(`Hide ${r.entityType} field ${r.id}${called(r, true)}; preserve its values.`);
        writes.push({ args: ["audiences", "fields", "update", r.id, "--entity-type", r.entityType, "--hidden", "true"], kind: "field", id: r.id });
      } else if (r.kind === "signal") {
        lines.push(`Pause signal ${r.id}${called(r, true)}.`);
        writes.push({ args: ["signals", "pause", r.id], kind: "signal", id: r.id });
      } else if (r.kind === "schedule") {
        lines.push(`Pause schedule ${r.id}${called(r, true)}.`);
        writes.push({ args: ["schedules", "update", r.id, "--input", '{"status":"paused"}'], kind: "schedule", id: r.id });
      } else if (r.kind === "routine" || r.kind === "function") {
        left.push(`Still live in Clay: ${r.kind} ${r.id}${called(r)}. The Clay CLI cannot remove it; remove it in Clay if it should go.`);
      } else throw new FactoryError(`Cannot retire ${r.kind} ${r.id}: invalid kind or entity type in resources.json. No cleanup was performed.`);
    }
    if (!confirm) return [...lines, ...blockers, ...left, "Preview only. Review the IDs, then pass --confirm to apply."];
    if (blockers.length) throw new FactoryError(`${blockers.join(" ")} No cleanup was performed.`);
    const by = userInfo().username;
    if (play.status !== "retired") {
      appendEvent(f, ref, "note", { retired: { by, from: play.status, message: play.statusMessage ?? null } }, play.stage);
      play = setStatus(f, play, "retired", `Retired by ${by}: cleaning up its Clay resources`);
    }
    for (const w of writes) {
      const result = performAction(f, ref, w.args, { liveChecked: true });
      if (result.exitCode === 0 || notFound(result)) {
        markResourceRetired(f, client, w.kind, w.id);
        continue;
      }
      throw new FactoryError(`Retirement stopped at ${w.args.join(" ")}: ${result.stderr.trim() || `Clay exit ${result.exitCode}`}. Earlier successful actions are in the ledger. Inspect Clay, then run gw retire ${refString(ref)} --confirm again to resume; finished resources are skipped.`);
    }
    setStatus(f, play, "retired", `Retired by ${by}${left.length ? `; ${left.length} resource(s) left in Clay` : ""}`);
    appendEvent(f, ref, "note", { retirement: { confirmedBy: by, actions: writes.map((w) => w.args) } });
    saveMilestone(f, ref, "retired");
    return [
      ...lines,
      ...left,
      `Retirement cleanup ${left.length ? "finished for what Greenware can change" : "complete"}: ${writes.length} action(s). The play is retired; its history is preserved.`,
    ];
  } finally {
    lease.release();
  }
}
