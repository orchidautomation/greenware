/** The short filter `field:<name>=<value>` of a staging, held or output audience (ORCHID-747): Gate A writes it in the field's own type. */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { advance } from "../src/core/engine.ts";
import { clayConfigHome, loadClient } from "../src/core/factory.ts";
import { sameFilter } from "../src/core/audience-filter.ts";
import { fieldConditions } from "../src/core/field-filter.ts";
import { isGateApproved } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { loadSetup } from "../src/core/setup.ts";
import { validateStage } from "../src/core/validate.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { approveShown, decideShown as decideGate, type TempFactory, tempFactory } from "./helpers.ts";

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
  ["date", "9999-12-31", [{ operator: "After", value: "9999-12-30T23:59:59.999Z" }]],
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
    // Clay's own copy: the play's committed record leaves a person's address out.
    expect(JSON.stringify(inClay("audiences", "get", setup.audiences[list]!).filter)).toBe(JSON.stringify({ type: "GroupOp", combinationMode: "And", items: conditions.map((c) => leaf(id, c)) }));
    expect(JSON.stringify(setup.audienceFilters[list]).includes("ann@")).toBe(false);
    // Nobody was asked yet, and to Clay a yes/no field nobody filled in is a no.
    expect(setup.audienceCounts[list]).toBe(value === "No" ? 3 : 0);
  });
}

for (const [dataType, value, says] of [["boolean", "maybe", "It takes true or false"], ["boolean", "", "true or false"], ["number", "many", "a number, in digits only"], ["number", "9007199254740993", "no more than 15"], ["number", "9".repeat(400), "no more than 15"], ["date", "9999-12-31T23:59:59-05:00", "2026-12-25"], ["date", "2026-02-30", "2026-12-25"], ["date", "today", "a day"]] as const) {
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
  approveShown(t.f, ref, { updateAudiences: [id], report: (l) => lines.push(l) });
  expect(lines.join("\n")).toContain("saved (can't be counted) → reviewed 0 records");
  expect(inClay("audiences", "get", id).filter.items).toEqual([leaf(field, { operator: "True" })]);
});

test("a refused change to a saved list ends with the approval to paste: every flag typed, and the list named", async () => {
  const { ref, dir } = await planned("boolean", "true");
  // Two lists saved before, with a filter this plan changes.
  const path = join(dir, "prereqs.json");
  const prereqs = JSON.parse(readFileSync(path, "utf8"));
  const saved = (n: number) => ({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "employees", dataPath: ["employees"], operator: "GreaterThan", value: n, entityType: "ACCOUNT" }] });
  const ids = ["Big", "Bigger"].map((name) => inClay("audiences", "create", "--entity-type", "companies", "--name", name, "--description", "x", "--filter", JSON.stringify(saved(900))).id as string);
  prereqs.audiences.push(...ids.map((id, i) => ({ id, entityType: "companies", name: ["Big", "Bigger"][i], description: "x", role: "suppression", query: "count from companies where employees > 200", filter: saved(200) })));
  writeFileSync(path, JSON.stringify(prereqs));
  const main = join(import.meta.dir, "..", "src", "cli", "main.ts");
  const sh = (command: string) => {
    const r = Bun.spawnSync(["bash", "-c", `gw() { bun ${JSON.stringify(main)} "$@"; }\n${command}`], { env: { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", COLUMNS: "80", NO_COLOR: "1" } });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  sh("gw show acme/short");
  const first = sh(`gw approve acme/short --gate A --comment "Dana's list is right" --as-is --update-audience ${ids[0]}`);
  expect([first.code, first.err]).toEqual([1, expect.stringContaining("won't change a saved audience")]);
  const command = /→ (gw approve(?:.*\\\n)*.*)/.exec(first.out)![1]!;
  for (const word of ["--gate A", "--as-is", "Dana's list is right", ...ids.map((id) => `--update-audience ${id}`)]) expect(command).toContain(word);
  const pasted = sh(command);
  expect([pasted.code, pasted.err]).toEqual([0, expect.any(String)]);
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
  for (const id of ids) expect(inClay("audiences", "get", id).filter).toEqual(saved(200));
});

test("two spellings of one moment are one filter, and two moments are not", () => {
  const after = (value: string, operator = "After") => ({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", operator, value }] });
  for (const same of ["2026-12-26T00:00:00Z", "2026-12-26T00:00:00.000000Z", "2026-12-26T00:00Z", "2026-12-26T02:00:00+02:00"]) expect([same, sameFilter(after("2026-12-26T00:00:00.000Z"), after(same))]).toEqual([same, true]);
  // The last two: a day alone may be read in another time zone, and dropped milliseconds name another moment.
  for (const other of ["2026-12-26T00:00:00.001Z", "2026-12-26T00:00:00.0001Z", "2026-12-26T00:00:00", "2026-12-26"]) expect([other, sameFilter(after("2026-12-26T00:00:00.000Z"), after(other))]).toEqual([other, false]);
  expect(sameFilter(after("2026-12-25T23:59:59.999Z"), after("2026-12-25T23:59:59Z"))).toBe(false);
  expect(sameFilter(after("2026-12-26T00:00:00Z"), after("2026-12-26T00:00:00Z", "Before"))).toBe(false);
  // Text that looks like a moment is still text.
  expect(sameFilter(after("2026-12-26T00:00:00Z", "Equal"), after("2026-12-26T00:00:00.000Z", "Equal"))).toBe(false);
});

test("the first and last days a date can be need one condition, and a moment outside every year is refused", () => {
  expect(fieldConditions("date", "0000-01-01")).toEqual([{ operator: "Before", value: "0000-01-02T00:00:00.000Z" }]);
  expect(fieldConditions("date", "9999-12-31T23:59:59.999Z")).toEqual([{ operator: "After", value: "9999-12-31T23:59:59.998Z" }]);
  expect(fieldConditions("date", "9999-12-30")).toHaveLength(2);
  for (const out of ["9999-12-31T23:59:59-05:00", "0000-01-01T00:00:00+05:00"]) expect([out, fieldConditions("date", out)]).toEqual([out, null]);
});

test("a number is saved only as the number that was written", () => {
  const held = ["0", "-0.50", "007", "0.1", "9007199254740992", "123456789012345", "0.000000123456789012345", "1000000000000000000000000", "1.7976931348623157" + "0".repeat(20)];
  for (const v of held) expect([v, fieldConditions("number", v)]).toEqual([v, [{ operator: "Equal", value: Number(v) }]]);
  for (const v of ["9007199254740993", "-9007199254740993", "0.1000000000000000055", "12345678901234567890", "9".repeat(400), `0.${"0".repeat(400)}1`]) expect([v, fieldConditions("number", v)]).toEqual([v, null]);
});

test("a day in a date field is the whole UTC day, and a timestamp is that instant", () => {
  expect(fieldConditions("date", "2026-12-25T10:00:00+02:00")).toEqual([{ operator: "After", value: "2026-12-25T07:59:59.999Z" }, { operator: "Before", value: "2026-12-25T08:00:00.001Z" }]);
  for (const bad of ["2026-12-25T10:00", "2026-13-01", "2026-12-25T25:00Z", "25/12/2026", ""]) expect([bad, fieldConditions("date", bad)]).toEqual([bad, null]);
  expect(["-1.50", "+3", "1,000", "10%", "1e3", " 7 "].map((v) => fieldConditions("number", v)?.[0]!.value)).toEqual([-1.5, 3, undefined, undefined, undefined, 7]);
});
