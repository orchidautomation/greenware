import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { classify } from "../clay/classes.ts";
import { argParts, type ClayCallResult, clayx, errorEnvelope, EXIT_DENIED, factoryAudiences, unsafePathArg } from "../clay/clayx.ts";
import { assertStageContext, ClayTargetError, renderClayTargetError, resolveClayTarget, splitClientFlag } from "../clay/target.ts";
import { loadFactory, type Factory } from "../core/factory.ts";
import { checkedAudienceUpdate, PersonNeeded, StartRefused } from "../core/live-lists.ts";
import { playDir } from "../core/play.ts";
import { hideClayAnswer } from "../core/private-data.ts";

export interface GwClayResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** A Clay call's answer as a stage, a person's agent or a terminal may see it: without the credentials people typed into Clay (ORCHID-754). */
export function shownAnswer(r: ClayCallResult): GwClayResult {
  // Help and `--version` are text, and nothing of a client's is in them.
  return hideClayAnswer(r, { text: r.classified.help, read: r.classified.cls === "read" });
}

/**
 * `gw clay [--client <id>] …`: the whole command, as the CLI (and so the stage agents' shim) runs it. Which client,
 * stage and play the call runs as comes from GW_PLAY/GW_STAGE/GW_CLIENT or --client; an ambiguous factory is refused,
 * never guessed, and a stage call is refused unless GW_STAGE_PROOF proves the engine started that stage.
 *
 * It reads the factory and the environment on every call, like a fresh process would. The scripted fixtures call it
 * in-process instead of spawning `gw clay` (fixtures/scripted/gw-clay.ts).
 *
 * A person's new filter for an audience live plays run on throws PersonNeeded until `agreed` answers it.
 */
/** `--input-dir <dir>` on `workflows nodes create`: one call that creates every node file in order (GitHub #463). */
function bulkCreateFlag(args: string[]): { wf: string; dir: string; rest: string[] } | null {
  if (args.slice(0, 3).join(" ") !== "workflows nodes create") return null;
  const at = args.findIndex((a) => a === "--input-dir" || a.startsWith("--input-dir="));
  if (at < 0) return null;
  const inline = args[at]!.startsWith("--input-dir=");
  const dir = inline ? args[at]!.slice("--input-dir=".length) : (args[at + 1] ?? "");
  const rest = args.filter((_, i) => i !== at && !(!inline && i === at + 1));
  return { wf: rest[3] ?? "", dir, rest };
}

/** Replace a `sourceNode` / `sourceNodeId` naming an earlier step (by file stem or node name) with the id just created. */
function resolveNodeRefs(value: unknown, ids: Map<string, string>): unknown {
  if (Array.isArray(value)) return value.map((x) => resolveNodeRefs(x, ids));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if ((k === "sourceNode" || k === "sourceNodeId") && typeof v === "string") {
      const maybe = ids.get(v) ?? ids.get(v.toLowerCase());
      out[k] = maybe ?? resolveNodeRefs(v, ids);
    } else out[k] = resolveNodeRefs(v, ids);
  }
  return out;
}

export function bulkCreateNodes(f: Factory, t: NonNullable<ReturnType<typeof resolveClayTarget>>, bulk: { wf: string; dir: string; rest: string[] }): GwClayResult {
  const { wf, dir } = bulk;
  if (!wf || !dir) return { exitCode: 2, stdout: "", stderr: errorEnvelope("usage", "gw clay workflows nodes create <wf> --input-dir <dir> needs a workflow and a folder of node JSON files") };
  const cwd = t.play && t.stage !== "human" ? playDir(f, t.play) : process.cwd();
  const badDir = unsafePathArg(["--input-dir", dir], cwd);
  if (badDir !== null) return { exitCode: EXIT_DENIED, stdout: "", stderr: errorEnvelope("path_outside_play", `argument ${JSON.stringify(badDir.slice(0, 80))} points outside the play folder; use a relative path inside it`) };
  let files: string[];
  try {
    files = readdirSync(resolve(cwd, dir)).filter((x) => x.endsWith(".json")).sort();
  } catch (e) {
    return { exitCode: 2, stdout: "", stderr: errorEnvelope("file_unreadable", `couldn't read the node folder ${dir}: ${(e as Error).message}`) };
  }
  const o = { factory: f, client: t.client, stage: t.stage, play: t.play, mode: f.config.clay };
  const ids = new Map<string, string>();
  const existing = new Map<string, string>();
  const g = clayx(["workflows", "graph", "get", wf, "--mode", "full"], o);
  if (g.exitCode !== 0) {
    const shown = shownAnswer(g);
    return { exitCode: shown.exitCode, stdout: "", stderr: shown.stderr || errorEnvelope("failed", `couldn't read ${wf}'s graph before creating nodes`) };
  }
  try {
    const body = JSON.parse(g.stdout) as { nodes?: Array<{ id?: unknown; nodeId?: unknown; name?: unknown }>; summary?: { nodes?: Array<{ id?: unknown; nodeId?: unknown; name?: unknown }> } };
    for (const n of [...(body.nodes ?? []), ...(body.summary?.nodes ?? [])]) {
      const id = typeof n.id === "string" ? n.id : typeof n.nodeId === "string" ? n.nodeId : "";
      const name = typeof n.name === "string" ? n.name : "";
      if (id && name) existing.set(name.toLowerCase(), id);
    }
  } catch {
    return { exitCode: 2, stdout: "", stderr: errorEnvelope("file_unreadable", `couldn't read ${wf}'s graph before creating nodes`) };
  }
  const created: Array<{ file: string; name: string; nodeId: string }> = [];
  const skipped: Array<{ file: string; name: string; nodeId: string }> = [];
  for (const file of files) {
    const stem = file.replace(/\.json$/, "");
    const path = join(dir, file);
    const badFile = unsafePathArg(["--file", path], cwd);
    if (badFile !== null) return { exitCode: EXIT_DENIED, stdout: JSON.stringify({ created, skipped }), stderr: errorEnvelope("path_outside_play", `argument ${JSON.stringify(badFile.slice(0, 80))} points outside the play folder; use a relative path inside it`) };
    let text: string;
    try {
      text = readFileSync(resolve(cwd, path), "utf8");
    } catch {
      return { exitCode: 2, stdout: JSON.stringify({ created, skipped }), stderr: errorEnvelope("file_unreadable", `${file} can't be read from ${dir}`) };
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return { exitCode: 2, stdout: JSON.stringify({ created, skipped }), stderr: errorEnvelope("file_unreadable", `${file} is not valid JSON`) };
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return { exitCode: 2, stdout: JSON.stringify({ created, skipped }), stderr: errorEnvelope("file_unreadable", `${file} must hold a JSON object`) };
    }
    const obj = payload as Record<string, unknown>;
    const name = typeof obj.name === "string" && obj.name.trim() ? obj.name : stem;
    const prior = existing.get(name.toLowerCase());
    if (prior) {
      ids.set(stem.toLowerCase(), prior);
      ids.set(name.toLowerCase(), prior);
      skipped.push({ file, name, nodeId: prior });
      continue;
    }
    const resolved = resolveNodeRefs(obj, ids);
    const r = clayx(["workflows", "nodes", "create", wf, "--input", JSON.stringify(resolved)], o);
    if (r.exitCode !== 0) {
      const shown = shownAnswer(r);
      return { exitCode: shown.exitCode, stdout: JSON.stringify({ created, skipped }), stderr: shown.stderr || errorEnvelope("failed", `creating ${file} failed`) };
    }
    let nodeId = "";
    try {
      const answer = JSON.parse(r.stdout) as { nodeId?: unknown; id?: unknown };
      nodeId = typeof answer.nodeId === "string" ? answer.nodeId : typeof answer.id === "string" ? answer.id : "";
    } catch {
      // A caller that got a node back without JSON still has it made; the next read finds its id.
    }
    if (nodeId) {
      ids.set(stem.toLowerCase(), nodeId);
      ids.set(name.toLowerCase(), nodeId);
    }
    created.push({ file, name, nodeId });
  }
  return { exitCode: 0, stdout: `${JSON.stringify({ created, skipped })}\n`, stderr: "" };
}

export function gwClay(rest: string[], agreed?: string): GwClayResult {
  const f = loadFactory();
  try {
    const { client, rest: args } = splitClientFlag(rest);
    const t = resolveClayTarget(f, { GW_PLAY: process.env.GW_PLAY, GW_STAGE: process.env.GW_STAGE, GW_CLIENT: process.env.GW_CLIENT }, { client });
    assertStageContext(f, t, process.env.GW_STAGE_PROOF);
    const bulk = bulkCreateFlag(args);
    if (bulk) return bulkCreateNodes(f, t, bulk);
    // One this factory didn't make is refused by clayx whatever the answer, so nobody is asked about it.
    const { path } = classify(args);
    const checked = t.stage === "human" && path.join(" ") === "audiences update" && factoryAudiences(f, t.client).some((a) => argParts(args, path.length).positionals.includes(a.id));
    if (checked) checkedAudienceUpdate(f, t.client.id, args, agreed);
    const r = clayx(args, { factory: f, client: t.client, stage: t.stage, play: t.play, mode: f.config.clay, ...(checked ? { audienceChecked: true as const } : {}) });
    return shownAnswer(r);
  } catch (e) {
    if (e instanceof StartRefused && !(e instanceof PersonNeeded)) return { exitCode: EXIT_DENIED, stdout: "", stderr: errorEnvelope("audience_update_refused", e.message) };
    if (!(e instanceof ClayTargetError)) throw e;
    const r = renderClayTargetError(e);
    return { exitCode: r.exitCode, stdout: "", stderr: r.stderr };
  }
}
