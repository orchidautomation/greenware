import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../clay/clayx.ts";
import { FactoryError, type Factory, loadClient } from "./factory.ts";
import { loadPlay, type PlayRef, playDir, refString } from "./play.ts";
import { BuildRecord } from "./schemas.ts";
import { RESULT_NODE } from "./validate.ts";

/**
 * `gw export <play>`: the play's results as a CSV. On a workspace without Audiences this is where a play's
 * output lands: one row per completed run with the `[GREENWARE] result` node's output, from Clay's own run
 * export (a read). Written to deliverables/results.csv in the play folder.
 */
export function exportResults(f: Factory, ref: PlayRef, opts: { status?: string; waitSeconds?: number } = {}): { path: string; workflowId: string; nodeId: string } {
  const play = loadPlay(f, ref);
  const dir = playDir(f, ref);
  const buildFile = join(dir, "build.json");
  if (!existsSync(buildFile)) throw new FactoryError(`${refString(ref)} has no build yet; results come from its built workflow.`);
  const build = BuildRecord.parse(JSON.parse(readFileSync(buildFile, "utf8")));
  const node = build.nodes.find((n) => n.name.startsWith(RESULT_NODE));
  if (!node) throw new FactoryError(`${refString(ref)}'s workflow has no "${RESULT_NODE}" node to export; it writes its results elsewhere (see deliverables/README.md).`);
  mkdirSync(join(dir, "deliverables"), { recursive: true });
  const path = join(dir, "deliverables", "results.csv");
  const args = ["workflows", "runs", "export", "start", build.workflowId, "--node", node.id, "--status", opts.status ?? "completed", "--wait", String(opts.waitSeconds ?? 240), "--output", path];
  const r = clayx(args, { factory: f, client: loadClient(f, play.client), stage: "human", play: ref, mode: f.config.clay });
  if (r.exitCode !== 0) throw new FactoryError(`clay workflows runs export failed (exit ${r.exitCode}): ${r.stderr.trim().slice(0, 300)}`);
  if (!existsSync(path)) throw new FactoryError(`Clay finished the export but wrote no file at ${path}: ${r.stdout.trim().slice(0, 200)}`);
  return { path, workflowId: build.workflowId, nodeId: node.id };
}
