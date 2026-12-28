import { type Factory, FactoryError } from "../core/factory.ts";
import type { PlayRef } from "../core/play.ts";
import type { ClientConfig } from "../core/schemas.ts";
import { clayx, notFound } from "./clayx.ts";
import { type FactoryResource, loadResources } from "./resources.ts";

export interface Liveness {
  /** What keeps the workflow running, or why nobody can tell whether it was deleted, with the step that settles it. */
  blocker?: string;
  /** Clay no longer has it: somebody deleted it there. */
  gone?: true;
  /** Clay shows no such workflow here, which doesn't say that it was deleted. `fix`: where gw has to look instead. */
  elsewhere?: { why: string; fix?: string };
}

/** Where gw made something, when that isn't the workspace and mode it reads now, and how it reads there again. */
export function madeElsewhere(f: Factory, client: ClientConfig, r: FactoryResource): { where: string; fix: string } | null {
  const workspace = r.workspaceId && r.workspaceId !== client.clayWorkspaceId ? r.workspaceId : null;
  const mode = r.mode && r.mode !== f.config.clay ? r.mode : null;
  if (!workspace && !mode) return null;
  return {
    where: `${workspace ? `in workspace ${workspace}, and the client is pinned to ${client.clayWorkspaceId ?? "none"}` : ""}${workspace && mode ? "; " : ""}${mode ? `in ${mode} mode, and gw runs in ${f.config.clay} mode` : ""}`,
    fix: [
      ...(mode ? [`have gw run in ${mode} mode (clay: in factory.yaml, or GW_CLAY)`] : []),
      ...(workspace ? [`set clayWorkspaceId to ${workspace} in clients/${client.id}/client.yaml and sign in there with gw client login ${client.id}`] : []),
    ].join(", and "),
  };
}

/**
 * Clay's "not found" for a workflow. It also comes back from another workspace, and from the twin for what was made live,
 * so it means deleted only for one that gw recorded in this workspace and this mode when it made it.
 */
function notInClay(f: Factory, client: ClientConfig, id: string): Liveness {
  const made = loadResources(f, client).find((r) => r.kind === "workflow" && r.id === id);
  const other = made && madeElsewhere(f, client, made);
  if (made?.workspaceId && made.mode && !other) return { gone: true };
  const why = `Clay shows no workflow ${id}, and ${other ? `it was made ${other.where}` : made ? "it was recorded without its workspace and mode" : "resources.json doesn't list it as one gw made"}, so nobody can tell whether it was deleted`;
  return {
    elsewhere: { why, ...(other ? { fix: other.fix } : {}) },
    blocker: `${why}. ${other ? `To look where it was made: ${other.fix}. Then run this again.` : "If it was deleted: archive the play's audiences and hide its fields in Clay yourself, and leave the play as it is."}`,
  };
}

/**
 * Whether Clay still serves a workflow: published, or with live trigger assignments. Reads Clay; throws
 * when either answer can't be verified. One that was deleted there serves nothing. `consequence` ends the message: what was not done.
 */
export function workflowLiveness(f: Factory, ref: PlayRef, client: ClientConfig, id: string, consequence: string): Liveness {
  const read = { factory: f, client, stage: "human" as const, play: ref, mode: f.config.clay };
  const result = clayx(["workflows", "get", id], read);
  if (notFound(result)) return notInClay(f, client, id);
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
