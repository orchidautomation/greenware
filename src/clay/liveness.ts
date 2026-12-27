import { type Factory, FactoryError } from "../core/factory.ts";
import type { PlayRef } from "../core/play.ts";
import type { ClientConfig } from "../core/schemas.ts";
import { clayx } from "./clayx.ts";

/**
 * Whether Clay still serves a workflow: published, or with live trigger assignments. Reads Clay; throws
 * when either answer can't be verified. `consequence` ends the message: what was not done.
 */
export function workflowLiveness(f: Factory, ref: PlayRef, client: ClientConfig, id: string, consequence: string): { blocker?: string } {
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
