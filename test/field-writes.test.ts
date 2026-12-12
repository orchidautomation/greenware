import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { fieldMapErrors } from "../src/core/checks.ts";
import { decide } from "../src/core/decisions.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { type DraftNode, type FieldMap, fieldWriteErrors } from "../src/core/fields.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { withClientFields } from "./field-facts.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// ORCHID-286: what a built draft writes to Audiences, against the client's field map.
let t: TempFactory;
afterEach(() => t?.cleanup());

const field = (id: string, name: string, writable: boolean) => ({ entityType: "companies" as const, id, name, dataType: "text", writable });
const MAP: FieldMap = { icp_score: field("f_fit_score", "Fit Score (Salesforce)", false), tier: field("f_tier", "Account Tier", true) };

const rule = (items: unknown[], combinationMode = "And") => ({ conditionalMode: "rules", nodeType: "conditional", rulesConditionalConfig: { rules: [{ id: "r1", condition: { type: "GroupOp", combinationMode, items } }] } });
const isLive = { type: "BinOp", dataPath: ["run_mode"], operator: "Equal", value: "live" };
const upsert = (inputs: Record<string, unknown>) => [{ toolType: "clay_action", actionKey: "upsert-audiences-record", inputMappingConfig: inputs }];
const lit = (value: unknown) => ({ type: "static", value });
const writes = (...ids: string[]) => ({ entity_type: lit("companies"), "lookupFields|domain": lit("x.com"), "recordFields|selectedRecordFields": lit(ids), ...Object.fromEntries(ids.map((id) => [`recordFields|${id}`, lit("v")])) });

function draft(writeInputs: Record<string, unknown>, guard: Record<string, unknown> = rule([isLive]), edge: Record<string, unknown> = { ruleId: "r1" }, extra: DraftNode[] = []): DraftNode[] {
  const node = (id: string, name: string, body: Record<string, unknown>): DraftNode => ({ id, name, body: { name, ...body } });
  return [
    node("n_guard", "Live?", { ...guard, incomingEdges: [{ sourceNode: "trigger_1" }] }),
    node("n_write", "Write tier", { nodeType: "tool", tools: upsert(writeInputs), incomingEdges: [{ sourceNode: "n_guard", ...edge }] }),
    ...extra,
  ];
}

const check = (nodes: DraftNode[], map: FieldMap = MAP, switches: Array<{ writesWhen: Record<string, boolean> }> = []) =>
  fieldWriteErrors({ client: "acme", map, nodes, switches, own: new Set(["f_gw"]), names: new Map([["f_owner", "Account Owner"]]) });

test("a write to a read-only mapped field fails, by id or by name, even behind the live guard", () => {
  expect(check(draft(writes("f_fit_score")))).toEqual([expect.stringContaining('node "Write tier" writes "Fit Score (Salesforce)" (fields.icp_score), which acme\'s field map marks read-only')]);
  expect(check(draft({ "recordFields|fit score (salesforce)": lit(9) }))).toEqual([expect.stringContaining("marks read-only")]);
  expect(check(draft({ "recordFields|writeMode|f_fit_score": lit("overwrite") }))).toEqual([expect.stringContaining("marks read-only")]);
});

test("a writable mapped field is written only behind an approval route", () => {
  const ok = (nodes: DraftNode[], switches: Array<{ writesWhen: Record<string, boolean> }> = []) => expect(check(nodes, MAP, switches)).toEqual([]);
  const refused = (nodes: DraftNode[], switches: Array<{ writesWhen: Record<string, boolean> }> = []) =>
    expect(check(nodes, MAP, switches)).toEqual([expect.stringContaining('writes "Account Tier" (fields.tier) without an approval branch')]);
  ok(draft(writes("f_tier")));
  // The default route, a test of something else, a dry-run test, and an Or with an open side don't approve.
  refused(draft(writes("f_tier"), rule([isLive]), { isDefaultRoute: true }));
  refused(draft(writes("f_tier"), rule([{ type: "BinOp", dataPath: ["score"], operator: "Equal", value: "live" }])));
  refused(draft(writes("f_tier"), rule([{ type: "BinOp", dataPath: ["run_mode"], operator: "Equal", value: "dry_run" }])));
  refused(draft(writes("f_tier"), rule([isLive, { type: "BinOp", dataPath: ["score"], operator: "Equal", value: 1 }], "Or")));
  refused(draft(writes("f_tier"), { nodeType: "code" }));
  // A declared write switch approves only at its writes-on value.
  const off = { type: "BinOp", dataPath: ["Dry Run"], operator: "False" };
  ok(draft(writes("f_tier"), rule([off])), [{ writesWhen: { "Dry Run": false } }]);
  refused(draft(writes("f_tier"), rule([off])), [{ writesWhen: { "Dry Run": true } }]);
  refused(draft(writes("f_tier"), rule([off])));
  // A second way in that skips the guard opens the write again, however long the path.
  const side: DraftNode = { id: "n_side", name: "Side", body: { nodeType: "code", incomingEdges: [{ sourceNode: "trigger_1" }] } };
  const nodes = draft(writes("f_tier"), rule([isLive]), { ruleId: "r1" }, [side]);
  (nodes[1]!.body.incomingEdges as unknown[]).push({ sourceNode: "n_side" });
  refused(nodes);
});

test("a way into a write that only the graph summary lists still counts", () => {
  const nodes = [...draft(writes("f_tier")), { id: "n_side", name: "Side", body: { nodeType: "code" } }];
  const run = (summaryEdges: unknown) => fieldWriteErrors({ client: "acme", map: MAP, nodes, summaryEdges, switches: [], own: new Set() });
  expect(run([{ sourceNodeId: "n_guard", targetNodeId: "n_write", routingCriteria: "r1" }])).toEqual([]);
  expect(run([{ sourceNodeId: "n_side", targetNodeId: "n_write", routingCriteria: "default" }])).toEqual([expect.stringContaining("without an approval branch")]);
});

test("a suggested command can't run what a field name holds", () => {
  const map: FieldMap = { tier: field("f_tier", "Tier $(touch x) `y`", false) };
  expect(check(draft(writes("f_tier")), map).join()).toContain("gw client decide acme fields.tier 'Tier $(touch x) `y`' --writable");
  expect(check(draft({ "recordFields|$(id) owner's": lit("v") }), MAP).join()).toContain(`fields.<concept> '$(id) owner'\\''s' --writable`);
  expect(check(draft({ "recordFields|Owner's Email": lit("v") }), MAP).join()).toContain(`fields.<concept> "Owner's Email" --writable`);
});

test("a write inside a loop with no way in listed isn't treated as approved", () => {
  const nodes: DraftNode[] = [
    { id: "n_a", name: "A", body: { nodeType: "code", incomingEdges: [{ sourceNode: "n_write" }] } },
    { id: "n_write", name: "Write tier", body: { nodeType: "tool", tools: upsert(writes("f_tier")), incomingEdges: [{ sourceNode: "n_a" }] } },
  ];
  expect(check(nodes)).toEqual([expect.stringContaining("without an approval branch")]);
});

test("once a map exists, a client field that isn't in it isn't written; Greenware's own fields are", () => {
  expect(check(draft(writes("f_owner")))).toEqual([expect.stringContaining('writes "Account Owner" (f_owner), a client field that isn\'t in acme\'s field map')]);
  expect(check(draft({ ...writes("f_gw"), "recordFields|[GREENWARE] Play": lit("p") }))).toEqual([]);
  // A "none" entry is still a map; no entry at all checks nothing.
  expect(check(draft(writes("f_owner")), { tier: { none: "no tier" } })).toHaveLength(1);
  expect(check(draft(writes("f_owner")), {})).toEqual([]);
});

test("a write whose fields can't be listed fails, wherever Clay nests the action", () => {
  expect(check(draft({ entity_type: lit("companies") }))).toEqual([expect.stringContaining("without a fixed list of fields: it maps no recordFields")]);
  expect(check(draft({ "recordFields|selectedRecordFields": { type: "reference", expression: "{{ids}}" } }))[0]).toContain("isn't a fixed list");
  const nested: DraftNode = { id: "n_w", name: "Waterfall", body: { nodeType: "tool", steps: [{ actionKey: "upsert-audiences-record", inputMappingConfig: writes("f_fit_score") }] } };
  expect(check([nested])).toEqual([expect.stringContaining("marks read-only")]);
});

/** The scripted Build, then one more field on the held-outcome write: what a build agent could do. */
function buildingAlso(ref: PlayRef, nodeName: string, fieldId: string): Runner {
  const inner = new ScriptedRunner("lookalikes");
  return {
    name: "scripted",
    async runStage(ctx) {
      const result = await inner.runStage(ctx);
      if (ctx.stage !== "build") return result;
      const clay = (args: string[]) => {
        const r = clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage: "build", play: loadPlay(t.f, ref), mode: "twin" });
        if (r.exitCode !== 0) throw new Error(`${args.join(" ")}: ${r.stderr}`);
        return r.json as { nodes: Array<{ id: string; name: string; tools: Array<{ inputMappingConfig: Record<string, unknown> }> }> };
      };
      const built = JSON.parse(await Bun.file(join(ctx.dir, "build.json")).text()) as { workflowId: string };
      const node = clay(["workflows", "graph", "get", built.workflowId, "--mode", "full"]).nodes.find((n) => n.name === nodeName)!;
      const tool = node.tools[0]!;
      const selected = tool.inputMappingConfig["recordFields|selectedRecordFields"] as { value: string[] };
      const inputs = { ...tool.inputMappingConfig, "recordFields|selectedRecordFields": lit([...selected.value, fieldId]), [`recordFields|${fieldId}`]: lit("B") };
      const file = "extra-write.json";
      writeFileSync(join(ctx.dir, file), JSON.stringify({ tools: [{ ...tool, inputMappingConfig: inputs }] }));
      clay(["workflows", "nodes", "update", built.workflowId, node.id, "--input", file]);
      clay(["workflows", "nodes", "get", built.workflowId, node.id]);
      return result;
    },
  };
}

async function toGateA(map: Array<[string, string, boolean]>): Promise<PlayRef> {
  t = tempFactory({ gold: true });
  await withClientFields(t.f);
  for (const [concept, value, writable] of map) decide(t.f, "acme", { key: `fields.${concept}`, value, writable });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "writes" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  return ref;
}

const failures = (ref: PlayRef) => JSON.stringify(loadPlay(t.f, ref).attempts.filter((a) => a.stage === "build"));
const PENDING = "Write to Audiences: held:pending_ae_review";

test("a build that writes only Greenware's fields passes with a map", async () => {
  const ref = await toGateA([["icp_score", "f_fit_score", false]]);
  await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
}, 30_000);

test("Build fails a draft that writes a read-only mapped field, so it never reaches Gate B", async () => {
  const ref = await toGateA([["tier", "f_tier", false]]);
  await advance(t.f, ref, { runner: buildingAlso(ref, PENDING, "f_tier") });
  expect(loadPlay(t.f, ref).stage).toBe("build");
  expect(failures(ref)).toContain("field map marks read-only");
  expect(failures(ref)).toContain("gw reopen acme/writes --gate A");
}, 30_000);

test("a writable mapped field behind the Live ledger guard passes Build and Verify", async () => {
  const ref = await toGateA([["tier", "f_tier", true]]);
  await advance(t.f, ref, { runner: buildingAlso(ref, PENDING, "f_tier") });
  expect(failures(ref)).not.toContain("approval branch");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  // The same draft under a read-only map is what Verify would refuse, with the way back.
  const workflow = (JSON.parse(await Bun.file(join(playDir(t.f, ref), "build.json")).text()) as { workflowId: string }).workflowId;
  decide(t.f, "acme", { key: "fields.tier", value: "f_tier" });
  const errors = fieldMapErrors(t.f, loadPlay(t.f, ref), "verify", workflow);
  expect(errors.join("\n")).toContain("marks read-only");
  expect(errors.at(-1)).toContain("gw retry acme/writes --from build");
}, 30_000);
