import { userInfo } from "node:os";
import { clayx, reconcilePending } from "../clay/clayx.ts";
import { ownedResources } from "../clay/actions.ts";
import { markResourceRetired } from "../clay/resources.ts";
import { snapshotOf } from "./checks.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { acquireLease, newRunId, PlayBusyError } from "./lease.ts";
import { appendEvent, loadPlay, type PlayRef, refString, setStatus } from "./play.ts";

export function runPersonAction(f: Factory, ref: PlayRef, args: string[], confirmed: boolean) {
  if (process.env.GW_STAGE || process.env.GW_PLAY) throw new FactoryError("Workspace actions must be run by a person outside a stage session.");
  if (!confirmed) throw new FactoryError("Review the play and exact Clay arguments, then pass --confirm before -- to run this action.");
  loadPlay(f, ref);
  return clayx(args, { factory: f, client: loadClient(f, ref.client), stage: "human", play: ref, mode: f.config.clay, personConfirmed: true });
}

const notFound = (r: { exitCode: number; stderr: string }) => {
  if (r.exitCode === 6) return true;
  try {
    return (JSON.parse(r.stderr.trim().split("\n").at(-1) ?? "") as { error?: { code?: string } }).error?.code === "not_found";
  } catch {
    return false;
  }
};

/**
 * `gw retire`: preview, then (with --confirm) clean up every Clay resource the play's registry entries name.
 * Confirming retires the play first, so nothing resumes it while cleanup is half done; rerunning `gw retire
 * --confirm` resumes, skipping entries already retired and treating a resource Clay no longer has as done.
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
      if (found.state === "adopted") lines.push(`Found ${r.kind} ${found.resource.id} (${r.name}), left by a create that timed out.`);
      else if (found.state === "gone") lines.push(`No ${r.kind} named ${JSON.stringify(r.name)} exists in Clay; the earlier create never finished.`);
      else if (found.state === "ambiguous") blockers.push(`Clay holds several ${r.kind} resources named ${JSON.stringify(r.name)} (${found.ids.join(", ")}) after a create timed out. Remove the extras in Clay, keep none or one, then rerun.`);
      else left.push(`Unconfirmed ${r.kind} create${r.name ? ` named ${JSON.stringify(r.name)}` : ""}: ${found.reason}. Look for it in Clay.`);
    }
    const resources = ownedResources(f, ref).filter(({ resource: r }) => !r.pending);
    const snap = snapshotOf(f, ref);
    if (play.status === "done" && play.deliverable === "workflow" && !snap) throw new FactoryError("Cannot verify the signed workflow snapshot for this completed play. No cleanup was performed.");
    if (snap && !resources.some(({ resource: r }) => r.kind === "workflow" && r.id === snap.workflowId)) {
      throw new FactoryError(`Cannot establish ownership of the reviewed workflow ${snap.workflowId} in resources.json. No cleanup was performed.`);
    }
    const writes: Array<{ args: string[]; kind: "audience" | "field" | "signal" | "schedule"; id: string }> = [];
    if (play.status !== "stopped" && play.status !== "done" && play.status !== "retired") blockers.push("Stop this play with gw stop before retiring its resources.");
    const done = resources.filter(({ resource: r }) => r.retiredAt).length;
    if (done) lines.push(`Already retired: ${done} resource(s).`);
    for (const { resource: r, keep } of resources) {
      if (r.retiredAt) continue;
      if (keep) lines.push(`Keep ${r.kind} ${r.id} (${r.name}): ${keep}.`);
      else if (r.kind === "workflow") {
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
      } else if (r.kind === "node-group") lines.push(`Keep node group ${r.id} (${r.name}) with its workflow ${r.workflowId ?? "(unknown)"}.`);
      else if (r.kind === "alert") lines.push(`Keep alert ${r.id} (${r.name || "unnamed"}) with its workflow ${r.workflowId ?? "(unknown)"}.`);
      else if (r.kind === "audience") {
        lines.push(`Archive audience ${r.id} (${r.name}).`);
        writes.push({ args: ["audiences", "archive", r.id], kind: "audience", id: r.id });
      } else if (r.kind === "field" && (r.entityType === "people" || r.entityType === "companies")) {
        lines.push(`Hide ${r.entityType} field ${r.id} (${r.name}); preserve its values.`);
        writes.push({ args: ["audiences", "fields", "update", r.id, "--entity-type", r.entityType, "--hidden", "true"], kind: "field", id: r.id });
      } else if (r.kind === "signal") {
        lines.push(`Pause signal ${r.id}${r.name ? ` (${r.name})` : ""}.`);
        writes.push({ args: ["signals", "pause", r.id], kind: "signal", id: r.id });
      } else if (r.kind === "schedule") {
        lines.push(`Delete schedule ${r.id}${r.name ? ` (${r.name})` : ""}.`);
        writes.push({ args: ["schedules", "delete", r.id], kind: "schedule", id: r.id });
      } else if (r.kind === "routine" || r.kind === "function") {
        left.push(`Still live in Clay: ${r.kind} ${r.id} (${r.name}). The Clay CLI cannot remove it; remove it in Clay if it should go.`);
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
      const result = runPersonAction(f, ref, w.args, true);
      if (result.exitCode === 0 || notFound(result)) {
        markResourceRetired(f, client, w.kind, w.id);
        continue;
      }
      throw new FactoryError(`Retirement stopped at ${w.args.join(" ")}: ${result.stderr.trim() || `Clay exit ${result.exitCode}`}. Earlier successful actions are in the ledger. Inspect Clay, then run gw retire ${refString(ref)} --confirm again to resume; finished resources are skipped.`);
    }
    setStatus(f, play, "retired", `Retired by ${by}${left.length ? `; ${left.length} resource(s) left in Clay` : ""}`);
    appendEvent(f, ref, "note", { retirement: { confirmedBy: by, actions: writes.map((w) => w.args) } });
    return [
      ...lines,
      ...left,
      `Retirement cleanup ${left.length ? "finished for what Greenware can change" : "complete"}: ${writes.length} action(s). The play is retired; its history is preserved.`,
    ];
  } finally {
    lease.release();
  }
}
