import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { bulkCreateNodes } from "../src/cli/gw-clay.ts";
import { loadClient } from "../src/core/factory.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

test("nodes create --input-dir creates files in order, resolves earlier ids, and skips on rerun (GitHub #463)", () => {
  t = tempFactory();
  const client = loadClient(t.f, "acme");
  const play = createPlay(t.f, "acme", "Build nodes");
  const o = { factory: t.f, client, play, stage: "build" as const, mode: "twin" as const };
  const wf = (clayx(["workflows", "create", "--name", "Bulk workflow"], o).json as { id: string }).id;
  const dir = join(playDir(t.f, play), "build");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "01-first.json"), JSON.stringify({ name: "First", nodeType: "code", code: "def handler(context):\n    return {'ok': True}\n" }));
  writeFileSync(join(dir, "02-second.json"), JSON.stringify({
    name: "Second", nodeType: "code", code: "def handler(context):\n    return {'ok': context.get_input('ok')}\n",
    incomingEdges: [{ sourceNode: "01-first" }],
    inputSchema: { type: "object", properties: { ok: { type: "boolean", sourceNodeId: "First", sourcePath: "$.ok" } } },
  }));
  const target = { client, stage: "build" as const, play };
  const r = bulkCreateNodes(t.f, target, { wf, dir, rest: [] });
  expect(r.exitCode).toBe(0);
  const out = JSON.parse(r.stdout) as { created: Array<{ file: string; name: string; nodeId: string }>; skipped: unknown[] };
  expect(out.created.map((x) => x.name)).toEqual(["First", "Second"]);
  expect(out.skipped).toEqual([]);
  const first = out.created[0]!.nodeId;
  const graph = clayx(["workflows", "graph", "get", wf, "--mode", "full"], o).json as { nodes: Array<{ id: string; name: string; incomingEdges?: Array<{ sourceNode?: string }>; inputSchema?: { properties?: { ok?: { sourceNodeId?: string } } } }> };
  const second = graph.nodes.find((n) => n.name === "Second")!;
  expect(second.incomingEdges?.[0]?.sourceNode).toBe(first);
  expect(second.inputSchema?.properties?.ok?.sourceNodeId).toBe(first);
  // A rerun skips both existing nodes and creates none.
  const again = bulkCreateNodes(t.f, target, { wf, dir, rest: [] });
  expect(again.exitCode).toBe(0);
  const after = JSON.parse(again.stdout) as { created: unknown[]; skipped: Array<{ name: string; nodeId: string }> };
  expect(after.created).toEqual([]);
  expect(after.skipped.map((x) => [x.name, x.nodeId])).toEqual([["First", first], ["Second", out.created[1]!.nodeId]]);
});
