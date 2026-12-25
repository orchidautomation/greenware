/** The short filter `field:<name>=<value>` of a staging, held or output audience (ORCHID-747): Gate A writes it in the field's own type. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { advance } from "../src/core/engine.ts";
import { clayConfigHome, loadClient } from "../src/core/factory.ts";
import { fieldConditions } from "../src/core/field-filter.ts";
import { decideGate, isGateApproved } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { loadSetup } from "../src/core/setup.ts";
import { validateStage } from "../src/core/validate.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
afterEach(() => t?.cleanup());

/** A play at Gate A whose plan adds a field of this type and a held audience on `field:<it>=<value>`. */
async function planned(dataType: string, value: string): Promise<{ ref: PlayRef; dir: string; list: string }> {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "short" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  const dir = playDir(t.f, ref);
  const list = "[GREENWARE] short: approved list";
  const path = join(dir, "prereqs.json");
  const prereqs = JSON.parse(readFileSync(path, "utf8"));
  prereqs.fields.push({ entityType: "companies", name: "[GREENWARE] short: Approved", dataType, purpose: "The AE's answer" });
  prereqs.audiences.push({ entityType: "companies", name: list, description: "Approved by an AE", role: "held", filter: `field:[GREENWARE] short: Approved=${value}` });
  writeFileSync(path, JSON.stringify(prereqs));
  const plan = join(dir, "plan.md");
  writeFileSync(plan, readFileSync(plan, "utf8").replace(/(\| output \| .*\n)/, `$1| held | ${list} | audience.held.approved-list | new | 0 | structural: this play's own results |\n`));
  return { ref, dir, list };
}
const approve = (ref: PlayRef, updateAudiences?: string[], lines: string[] = []) => decideGate(t.f, ref, { gate: "A", decision: "approved", updateAudiences, report: (l) => lines.push(l) });
const errors = (dir: string) => validateStage("plan", dir, t.f.config, "acme/short", "workflow", true);
/** The client's twin, outside clayx: what an older gw left there. */
const inClay = (...args: string[]) => {
  const c = loadClient(t.f, "acme");
  const r = new ClayTwin(t.f.root, { workspaceName: `${c.name} (twin)`, configHome: clayConfigHome(t.f, c) }).exec(args, t.f.root, "lookalikes")!;
  return r.exitCode === 0 ? JSON.parse(r.stdout) : r;
};
const leaf = (id: string, condition: object) => ({ type: "BinOp", key: id, dataPath: ["account_entity_field_values", "field", id], ...condition, entityType: "ACCOUNT" });

const SENT: [dataType: string, value: string, conditions: object[]][] = [
  ["boolean", "true", [{ operator: "True" }]],
  ["boolean", "No", [{ operator: "False" }]],
  ["number", "1", [{ operator: "Equal", value: 1 }]],
  ["date", "2026-12-25", [{ operator: "After", value: "2026-12-24T23:59:59.999Z" }, { operator: "Before", value: "2026-12-26T00:00:00.000Z" }]],
  // Text, email and url fields: exactly what an older gw sent, spaces and case included.
  ["text", " Held: 1 ", [{ operator: "Equal", value: " Held: 1 " }]],
  ["text", "", [{ operator: "Equal", value: "" }]],
  ["text", "true", [{ operator: "Equal", value: "true" }]],
  ["email", "ann@acme.example", [{ operator: "Equal", value: "ann@acme.example" }]],
  ["url", "acme.example", [{ operator: "Equal", value: "acme.example" }]],
];
for (const [dataType, value, conditions] of SENT) {
  test(`Gate A saves a held audience on a ${dataType} field that is ${JSON.stringify(value)}, in that type`, async () => {
    const { ref, dir, list } = await planned(dataType, value);
    expect(errors(dir)).toEqual([]);
    approve(ref);
    const setup = loadSetup(t.f, ref)!;
    const id = setup.fields["[GREENWARE] short: Approved"]!;
    expect(JSON.stringify(setup.audienceFilters[list])).toBe(JSON.stringify({ type: "GroupOp", combinationMode: "And", items: conditions.map((c) => leaf(id, c)) }));
    expect(setup.audienceCounts[list]).toBe(0);
  });
}

for (const [dataType, value, says] of [["boolean", "maybe", "It takes true or false"], ["boolean", "", "true or false"], ["number", "many", "a number, in digits only"], ["date", "2026-02-30", "2026-12-25"], ["date", "today", "a day"]] as const) {
  test(`a ${dataType} field that is ${JSON.stringify(value)} fails the plan, naming what works, and creates nothing`, async () => {
    const { ref, dir } = await planned(dataType, value);
    const [error, ...more] = errors(dir);
    expect(more).toEqual([]);
    expect(error).toContain(`filters on "[GREENWARE] short: Approved", a ${dataType} field, with ${JSON.stringify(value)}`);
    expect(error).toContain(says);
    expect(() => approve(ref)).toThrow("[GREENWARE] short: Approved");
    expect(isGateApproved(t.f, ref, "A")).toBe(false);
    expect(readEvents(t.f, ref).filter((e) => e.type === "clay.call" && (e.data as { args: string[] }).args.includes("create"))).toEqual([]);
    // The value its message suggests does work.
    const suggested = /"filter":"field:[^"]*=([^"]*)"/.exec(error!)![1]!;
    writeFileSync(join(dir, "prereqs.json"), readFileSync(join(dir, "prereqs.json"), "utf8").replace(`Approved=${value}"`, `Approved=${suggested}"`));
    expect(errors(dir)).toEqual([]);
    approve(ref);
  });
}

test("a list an older gw saved with text for a yes/no field needs no replan: the approval that names it corrects it", async () => {
  const { ref, list } = await planned("boolean", "true");
  const run = (args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage: "gate_a", play: ref, mode: "twin" }).json as { id: string };
  const field = run(["audiences", "fields", "create", "--entity-type", "companies", "--name", "[GREENWARE] short: Approved", "--data-type", "boolean"]).id;
  const { id } = run(["audiences", "create", "--entity-type", "companies", "--name", list, "--description", "x", "--filter", JSON.stringify({ type: "GroupOp", combinationMode: "And", items: [leaf(field, { operator: "True" })] })]);
  // The twin no longer saves such a filter, so put it where the older one did.
  const [state] = [...new Bun.Glob("**/state*.json").scanSync({ cwd: join(t.f.root, ".greenware"), dot: true, absolute: true })].filter((p) => readFileSync(p, "utf8").includes(id));
  writeFileSync(state!, readFileSync(state!, "utf8").replace(/"operator":\s*"True"/, '"operator":"Equal","value":"true"'));
  expect(inClay("audiences", "get", id).filter.items[0]).toEqual(leaf(field, { operator: "Equal", value: "true" }));

  expect(() => approve(ref)).toThrow(new RegExp(`older Greenware saved with its value as text[\\s\\S]*--update-audience ${id}`));
  const lines: string[] = [];
  approve(ref, [id], lines);
  expect(lines.join("\n")).toContain("saved (can't be counted) → reviewed 0 records");
  expect(inClay("audiences", "get", id).filter.items).toEqual([leaf(field, { operator: "True" })]);
});

test("a day in a date field is the whole UTC day, and a timestamp is that instant", () => {
  expect(fieldConditions("date", "2026-12-25T10:00:00+02:00")).toEqual([{ operator: "After", value: "2026-12-25T07:59:59.999Z" }, { operator: "Before", value: "2026-12-25T08:00:00.001Z" }]);
  for (const bad of ["2026-12-25T10:00", "2026-13-01", "2026-12-25T25:00Z", "25/12/2026", ""]) expect([bad, fieldConditions("date", bad)]).toEqual([bad, null]);
  expect(["-1.50", "+3", "1,000", "10%", "1e3", " 7 "].map((v) => fieldConditions("number", v)?.[0]!.value)).toEqual([-1.5, 3, undefined, undefined, undefined, 7]);
});
