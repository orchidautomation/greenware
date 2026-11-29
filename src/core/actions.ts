import { userInfo } from "node:os";
import { clayx, type ClayCallResult, errorEnvelope } from "../clay/clayx.ts";
import { DESTRUCTIVE_ACTIONS, ownedResources, personActionDenial } from "../clay/actions.ts";
import { classify } from "../clay/classes.ts";
import { workflowScope } from "../clay/resources.ts";
import { snapshotOf } from "./checks.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { acquireLease, newRunId, PlayBusyError } from "./lease.ts";
import { appendEvent, loadPlay, type PlayRef } from "./play.ts";
import type { ClientConfig } from "./schemas.ts";

export interface PersonActionOptions {
  /** Ids the person acknowledged the factory doesn't own (`gw action --acknowledge-unowned <id>`). */
  acknowledgeUnowned?: readonly string[];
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

export function retirePlay(f: Factory, ref: PlayRef, confirm: boolean): string[] {
  if (process.env.GW_STAGE || process.env.GW_PLAY) throw new FactoryError("Retirement must be run by a person outside a stage session.");
  const lease = acquireLease(f, ref, newRunId());
  if ("busy" in lease) throw new PlayBusyError(ref, lease.busy);
  try {
    const play = loadPlay(f, ref);
    const resources = ownedResources(f, ref);
    const client = loadClient(f, ref.client);
    const snap = snapshotOf(f, ref);
    if (play.status === "done" && !snap) throw new FactoryError("Cannot verify the signed workflow snapshot for this completed play. No cleanup was performed.");
    if (snap && !resources.some(({ resource: r }) => r.kind === "workflow" && r.id === snap.workflowId)) {
      throw new FactoryError(`Cannot establish ownership of the reviewed workflow ${snap.workflowId} in resources.json. No cleanup was performed.`);
    }
    const lines: string[] = [];
    const writes: string[][] = [];
    const blockers: string[] = [];
    if (play.status !== "stopped" && play.status !== "done") blockers.push("Stop this play with gw stop before retiring its resources.");
    for (const { resource: r, keep } of resources) {
      if (keep) lines.push(`Keep ${r.kind} ${r.id} (${r.name}): ${keep}.`);
      else if (r.kind === "workflow") {
        const { blocker } = workflowLiveness(f, ref, client, r.id, "No cleanup was performed.");
        if (blocker) blockers.push(blocker);
        else lines.push(`Keep unpublished workflow ${r.id} (${r.name}).`);
      } else if (r.kind === "audience") {
        lines.push(`Archive audience ${r.id} (${r.name}).`);
        writes.push(["audiences", "archive", r.id]);
      } else if (r.kind === "field" && (r.entityType === "people" || r.entityType === "companies")) {
        lines.push(`Hide ${r.entityType} field ${r.id} (${r.name}); preserve its values.`);
        writes.push(["audiences", "fields", "update", r.id, "--entity-type", r.entityType, "--hidden", "true"]);
      } else if (r.kind === "signal" || r.kind === "schedule" || r.kind === "alert") {
        lines.push(`Left in place: ${r.kind} ${r.id}${r.workflowId ? ` on workflow ${r.workflowId}` : ""}. Retire doesn't remove it; check it in Clay, or pause or delete it with gw action.`);
      } else throw new FactoryError(`Cannot retire ${r.kind} ${r.id}: invalid kind or entity type in resources.json. No cleanup was performed.`);
    }
    if (!confirm) return [...lines, ...blockers, "Preview only. Review the IDs, then pass --confirm to apply."];
    if (blockers.length) throw new FactoryError(`${blockers.join(" ")} No cleanup was performed.`);
    for (const args of writes) {
      const result = performAction(f, ref, args, { liveChecked: true });
      if (result.exitCode !== 0) {
        throw new FactoryError(`Retirement stopped at ${args.join(" ")}: ${result.stderr.trim() || `Clay exit ${result.exitCode}`}. Earlier successful actions are in the ledger. Inspect Clay before retrying.`);
      }
    }
    appendEvent(f, ref, "note", { retirement: { confirmedBy: userInfo().username, actions: writes } });
    return [...lines, `Retirement cleanup complete: ${writes.length} action(s). The local play and its history are preserved.`];
  } finally {
    lease.release();
  }
}
