import { userInfo } from "node:os";
import { clayx } from "../clay/clayx.ts";
import { ownedResources } from "../clay/actions.ts";
import { snapshotOf } from "./checks.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { acquireLease, newRunId, PlayBusyError } from "./lease.ts";
import { appendEvent, loadPlay, type PlayRef } from "./play.ts";

export function runPersonAction(f: Factory, ref: PlayRef, args: string[], confirmed: boolean) {
  if (process.env.GW_STAGE || process.env.GW_PLAY) throw new FactoryError("Workspace actions must be run by a person outside a stage session.");
  if (!confirmed) throw new FactoryError("Review the play and exact Clay arguments, then pass --confirm before -- to run this action.");
  loadPlay(f, ref);
  return clayx(args, { factory: f, client: loadClient(f, ref.client), stage: "human", play: ref, mode: f.config.clay, personConfirmed: true });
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
        const read = { factory: f, client, stage: "human" as const, play: ref, mode: f.config.clay };
        const result = clayx(["workflows", "get", r.id], read);
        const wf = result.json as { id?: string; publishedSnapshotId?: string | null } | undefined;
        if (result.exitCode !== 0 || wf?.id !== r.id || wf.publishedSnapshotId === undefined) {
          throw new FactoryError(`Cannot verify publication status for owned workflow ${r.id}. No cleanup was performed. ${result.stderr.trim()}`);
        }
        if (wf.publishedSnapshotId !== null) blockers.push(`Unpublish workflow ${r.id} in Clay first: the Clay CLI has no unpublish command. Never delete it as a substitute.`);
        else {
          const triggers = clayx(["workflows", "triggers", "list", "--workflow-id", r.id, "--scope", "live"], read);
          const live = triggers.json as { scope?: string; data?: unknown[] } | undefined;
          if (triggers.exitCode !== 0 || live?.scope !== "live" || !Array.isArray(live.data)) {
            throw new FactoryError(`Cannot verify live trigger assignments for ${r.id}. No cleanup was performed. ${triggers.stderr.trim()}`);
          }
          if (live.data.length) blockers.push(`Remove the live trigger assignments for workflow ${r.id} in Clay first.`);
          else lines.push(`Keep unpublished workflow ${r.id} (${r.name}).`);
        }
      } else if (r.kind === "audience") {
        lines.push(`Archive audience ${r.id} (${r.name}).`);
        writes.push(["audiences", "archive", r.id]);
      } else if (r.kind === "field" && (r.entityType === "people" || r.entityType === "companies")) {
        lines.push(`Hide ${r.entityType} field ${r.id} (${r.name}); preserve its values.`);
        writes.push(["audiences", "fields", "update", r.id, "--entity-type", r.entityType, "--hidden", "true"]);
      } else throw new FactoryError(`Cannot retire ${r.kind} ${r.id}: invalid kind or entity type in resources.json. No cleanup was performed.`);
    }
    if (!confirm) return [...lines, ...blockers, "Preview only. Review the IDs, then pass --confirm to apply."];
    if (blockers.length) throw new FactoryError(`${blockers.join(" ")} No cleanup was performed.`);
    for (const args of writes) {
      const result = runPersonAction(f, ref, args, true);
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
