import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, EXIT_TWIN_UNSUPPORTED } from "../src/clay/clayx.ts";
import { loadResources } from "../src/clay/resources.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { clayConfigHome, loadClient } from "../src/core/factory.ts";
import { createPlay } from "../src/core/play.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => t.cleanup());

function run(...args: string[]) {
  const client = loadClient(t.f, "acme");
  return new ClayTwin(t.f.root, { configHome: clayConfigHome(t.f, client) }).exec(args, t.f.root);
}

function result(...args: string[]) {
  const r = run(...args);
  expect(r?.exitCode).toBe(0);
  return JSON.parse(r!.stdout);
}

const fields = ["audiences", "fields"];
const filter = '{"type":"GroupOp","combinationMode":"And","items":[]}';

test("two plays keep distinct field and audience IDs and discover one another's resources by entity", () => {
  const client = loadClient(t.f, "acme");
  const call = (play: ReturnType<typeof createPlay>, args: string[]) => {
    const r = clayx(args, { factory: t.f, client, stage: "gate_a", play, mode: "twin" });
    expect(r.exitCode).toBe(0);
    return r.json as { id: string; data: unknown[] };
  };
  const p1 = createPlay(t.f, "acme", "first play", { id: "first" });
  const p2 = createPlay(t.f, "acme", "second play", { id: "second" });
  const createField = (entity: string, name: string, dataType: string) => [...fields, "create", "--entity-type", entity, "--name", name, "--data-type", dataType];
  const createAudience = (entity: string, name: string) => ["audiences", "create", "--entity-type", entity, "--name", name, "--filter", filter];
  const name = "[GREENWARE] MiXeD";
  const f1 = call(p1, createField("people", name, "text")).id;
  const f2 = call(p2, createField("companies", name, "number")).id;
  const a1 = call(p1, createAudience("people", name)).id;
  const a2 = call(p2, createAudience("companies", name)).id;
  expect([f1, a1]).toEqual(["audf_twin_new", "audseg_twin1"]);
  expect(new Set([f1, f2, a1, a2]).size).toBe(4);
  const owned = loadResources(t.f, client);
  expect(owned.map(r => [r.id, r.play])).toEqual([[f1, "acme/first"], [f2, "acme/second"], [a1, "acme/first"], [a2, "acme/second"]]);
  for (const [entity, play, f, a, dataType] of [["people", p2, f1, a1, "text"], ["companies", p1, f2, a2, "number"]] as const) {
    const fs = call(play, [...fields, "list", "--entity-type", entity, "--include-system"]).data;
    const audiences = call(play, ["audiences", "list", "--entity-type", entity]).data;
    expect(fs.filter(r => (r as { name: string }).name === name)).toEqual([expect.objectContaining({ id: f, entityType: entity, dataType, hidden: false })]);
    expect(audiences.filter(r => (r as { name: string }).name === name)).toEqual([expect.objectContaining({ id: a, entityType: entity })]);
    if (entity === "companies") {
      expect(fs).toContainEqual(expect.objectContaining({ id: "audf_customer" }));
      expect(audiences).toContainEqual(expect.objectContaining({ id: "audseg_closedwon45d" }));
    } else {
      expect(fs).not.toContainEqual(expect.objectContaining({ id: "audf_customer" }));
      expect(audiences).not.toContainEqual(expect.objectContaining({ id: "audseg_closedwon45d" }));
    }
  }
});

test("cleanup changes only the targeted resource, with observable readbacks and no ID recycling", () => {
  const entity = ["--entity-type", "companies"];
  const f = result(...fields, "create", ...entity, "--name", "Score", "--data-type", "number").id;
  const fieldRead = [...fields, "list", ...entity, "--filter", `id=${f}`, "--include-system"];
  expect(run(...fields, "update", f, "--entity-type", "people", "--hidden", "true")?.exitCode).toBe(6);
  expect(run(...fields, "update", f, ...entity, "--hidden", "true", "--order", "5")?.exitCode).toBe(EXIT_TWIN_UNSUPPORTED);
  expect(result(...fields, "delete", f, "--entity-type", "people")).toMatchObject({ ok: true });
  expect(result(...fieldRead).data).toEqual([expect.objectContaining({ id: f, hidden: false })]);
  expect(result(...fields, "update", f, ...entity, "--hidden", "true")).toMatchObject({ ok: true });
  expect(result(...fieldRead).data).toEqual([expect.objectContaining({ id: f, name: "Score", hidden: true })]);
  const ast = { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: f, dataPath: ["account_entity_field_values", "field", f], entityType: "ACCOUNT", operator: "Equal", value: 25 }] };
  const a = result("audiences", "create", ...entity, "--name", "Held", "--filter", JSON.stringify(ast)).id;
  expect(run(...fields, "delete", f, ...entity)?.exitCode).toBe(EXIT_TWIN_UNSUPPORTED);
  expect(result(...fieldRead).data).toEqual([expect.objectContaining({ id: f, hidden: true })]);
  expect(result("audiences", "update", a, "--description", "Changed")).toMatchObject({ id: a, name: "Held" });
  expect(result("audiences", "get", a)).toMatchObject({ id: a, description: "Changed", filter: ast });
  expect(result("audiences", "archive", a)).toMatchObject({ ok: true });
  expect(result("audiences", "archive", a)).toMatchObject({ ok: true });
  expect(run("audiences", "get", a)?.exitCode).toBe(6);
  expect(result("audiences", "list", ...entity).data).not.toContainEqual(expect.objectContaining({ id: a }));
  expect(result("audiences", "get", "audseg_closedwon45d")).toMatchObject({ name: "Closed-won last 45d" });
  expect(result(...fields, "delete", f, ...entity)).toMatchObject({ ok: true });
  expect(result(...fieldRead).data).toEqual([]);
  expect(result(...fields, "delete", f, ...entity)).toMatchObject({ ok: true });
  expect(result(...fields, "create", ...entity, "--name", "Score").id).not.toBe(f);
  expect(result(...fields, "list", ...entity).data).toContainEqual(expect.objectContaining({ id: "audf_customer" }));
});

test("no-audiences leaves its recording in charge even with populated twin state", () => {
  const twin = new ClayTwin(t.f.root, { configHome: clayConfigHome(t.f, loadClient(t.f, "acme")) });
  result(...fields, "create", "--entity-type", "people", "--name", "Visible only with Audiences");
  for (const args of [[...fields, "list", "--entity-type", "people"], ["audiences", "list", "--entity-type", "companies"]]) {
    expect(twin.exec(args, t.f.root, "no-audiences")).toBeNull();
  }
});

test("the live trigger list is what was published, never invented, and the read changes no state", () => {
  const wf = result("workflows", "create", "--name", "Test workflow").id;
  const trigger = result("workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}');
  const list = ["workflows", "triggers", "list", "--workflow-id", wf, "--scope", "live"];
  const state = join(t.f.root, ".greenware", "twin", "state.json");
  const before = readFileSync(state, "utf8");
  expect(result(...list)).toMatchObject({ scope: "live", data: [] });
  expect(readFileSync(state, "utf8")).toBe(before);
  expect(run("workflows", "triggers", "list", "--workflow-id", "wf_missing", "--scope", "live")?.exitCode).toBe(6);
  expect(run("workflows", "triggers", "list", "--workflow-id", "constructor", "--scope", "live")?.exitCode).toBe(6);
  result("workflows", "nodes", "create", wf, "--input", JSON.stringify({ name: "Result", nodeType: "code", incomingEdges: [{ sourceNode: trigger.workflowNodeId }] }));
  result("workflows", "publish", wf);
  // The publish kept what it made live, so the answer is that: not the draft, whose newer trigger isn't live.
  result("workflows", "triggers", "create", wf, "--input", '{"triggerType":"webhook"}');
  const published = clayx(list, { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", mode: "twin" });
  expect(published.json).toMatchObject({ scope: "live", data: [{ id: trigger.resourceId, triggerType: "manual", status: "live" }] });
  expect((published.json as { data: unknown[] }).data).toHaveLength(1);
  // A published version the twin kept nothing of has no answer, for it alone and for the whole workspace.
  const s = JSON.parse(readFileSync(state, "utf8")) as { workflows: Record<string, { publishedGraphs: object }> };
  s.workflows[wf]!.publishedGraphs = {};
  writeFileSync(state, JSON.stringify(s));
  for (const args of [list, ["workflows", "triggers", "list", "--scope", "live"]]) {
    expect(clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", mode: "twin" }).exitCode).toBe(EXIT_TWIN_UNSUPPORTED);
  }
});
