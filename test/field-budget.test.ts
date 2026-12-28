import { gateAList } from "../src/core/gate-asks.ts";
import { clientDir } from "../src/core/factory.ts";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { printDoctor, sharedStatusFilterChecks } from "../src/cli/doctor.ts";
import { statedByRecording } from "../src/core/agreed.ts";
import { advance } from "../src/core/engine.ts";
import { isSharedLedgerField } from "../src/core/field-budget.ts";
import { applyAutoApprove, GATE_ARTIFACTS, isGateApproved, loadApproval, reopenGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay, setStatus } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { expectedReplan } from "../src/core/replan.ts";
import { Prereqs } from "../src/core/schemas.ts";
import { loadSetup } from "../src/core/setup.ts";
import { validateStage } from "../src/core/validate.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { ScriptedRunner, SCRIPTED_DIR } from "../src/runner/scripted.ts";
import known from "../src/clay/commands.json" with { type: "json" };
import { approveShown, decideShown as decideGate, rewriteOutputs, type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

let t: TempFactory;
afterEach(() => { t?.cleanup(); delete process.env.GW_CLAY_BIN; });

const shared = ["Play", "Play Status", "Play At", "Play Mode", "Play Receipt"].map((n) => ({
  entityType: "companies", name: `[GREENWARE] ${n}`, dataType: n === "Play At" ? "date" : "text", purpose: "latest live receipt",
}));
const status = shared[1]!;
const field = (name: string, entityType = "companies", dataType = "text") => ({ entityType, name: `[GREENWARE] ${name}`, dataType, purpose: "play field" });
const five = Array.from({ length: 5 }, (_, i) => field(`Key ${i + 1}`));
const six = [...five, field("Key 6")];
const request = "Both entity types need a release segment.";
const dropOutputAudience = (dir: string) => writeFileSync(join(dir, "plan.md"), readFileSync(join(dir, "plan.md"), "utf8").replace(/^\| output \|.*\n/m, ""));
/** Hand-written prereqs.json no longer declares the plan's output audience, so the plan drops it too (Gate A re-runs the Plan validator). */
const write = (path: string, value: unknown) => {
  const body = path.endsWith("prereqs.json") && value && typeof value === "object" && !("triggers" in value)
    ? { triggers: [{ name: "closed-won", need: "sweep", type: "audience_scheduled", recordOrigin: "record" }], risks: [], ...value }
    : value;
  writeFileSync(path, JSON.stringify(body));
  if (path.endsWith("prereqs.json")) dropOutputAudience(dirname(path));
};

async function atGate(id: string) {
  const ref = createPlay(t.f, "acme", "lookalikes", { id });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  return ref;
}

test("the scripted play filters on its own status and binds writes to the signed ids of the shared fields and its own status", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("custom-lookalikes");
  const dir = playDir(t.f, ref);
  const pre = Prereqs.parse(JSON.parse(readFileSync(join(dir, "prereqs.json"), "utf8")));
  expect(pre.audiences[0]).toMatchObject({ name: "[GREENWARE] custom-lookalikes: qualified", filter: "field:[GREENWARE] custom-lookalikes: Status=held:pending_ae_review" });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  const fields = loadSetup(t.f, ref)!.fields;
  expect((await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes"), maxSteps: 1 })).stage).toBe("verify");
  const pending = JSON.parse(readFileSync(join(dir, "build", "pending.json"), "utf8"));
  const map = pending.tools[0].inputMappingConfig;
  expect(pending.incomingEdges).toMatchObject([{ ruleId: "live" }]);
  expect(map["recordFields|selectedRecordFields"].value.sort()).toEqual(Object.values(fields).sort());
  expect(map[`recordFields|${fields["[GREENWARE] Play"]}`].value).toBe("custom-lookalikes");
  expect(map[`recordFields|${fields["[GREENWARE] Play Status"]}`].value).toBe("custom-lookalikes:held:pending_ae_review");
  expect(map[`recordFields|${fields["[GREENWARE] custom-lookalikes: Status"]}`].value).toBe("held:pending_ae_review");
  expect(map[`recordFields|${fields["[GREENWARE] Play Mode"]}`].expression).toBe("{{run_mode}}");
  expect(map[`recordFields|${fields["[GREENWARE] Play At"]}`].expression).toBe("{{processed_at}}");
  expect(map[`recordFields|${fields["[GREENWARE] Play Receipt"]}`].expression).toBe("{{run_id}}");
}, 20_000);

function fakeWorkspace(createdOverrides: Record<string, string> = {}) {
  // The client's facts are already collected (a missing file would be collected from this fake, which has no audiences).
  writeFileSync(join(clientDir(t.f, "acme"), "workspace.json"), JSON.stringify(wsFacts({ audiences: { companies: [{ id: "audseg_closedwon45d", name: "Closed won", description: null }] } })));
  const bin = join(t.f.root, "fake-clay");
  writeFileSync(bin, `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("${known.version}"); process.exit(0); }
const flag = (name) => args[args.indexOf("--" + name) + 1];
const at = (name) => new URL(name, import.meta.url);
const db = at("fields.json"), fields = existsSync(db) ? JSON.parse(readFileSync(db)) : [];
appendFileSync(at("calls.jsonl"), JSON.stringify(args) + "\\n");
const [cmd, noun, verb] = args, name = flag("name"), entityType = flag("entity-type");
let result = {};
if (cmd === "audiences" && noun === "fields" && verb === "list") result = {data:fields.filter(f => f.entityType === entityType)};
if (cmd === "audiences" && noun === "fields" && verb === "create") {
  result = {id:"audf_" + fields.length, name, entityType, dataType:flag("data-type"), ...${JSON.stringify(createdOverrides)}};
  fields.push(result); writeFileSync(db, JSON.stringify(fields));
}
if (cmd === "audiences" && noun === "list") result = {data:[]};
if (cmd === "audiences" && noun === "create") result = {id:"audseg_" + entityType, name, entityType};
if (cmd === "audiences" && noun === "get") result = {id:noun, name:"saved", filter:{type:"GroupOp",combinationMode:"And",items:[]}};
if (cmd === "audiences" && noun === "records") result = {count:0};
console.log(JSON.stringify({workspace:{id:"ws_demo"},...result}));
`);
  chmodSync(bin, 0o755);
  process.env.GW_CLAY_BIN = bin;
  t.f.config.clay = "live";
  return () => {
    const p = join(t.f.root, "calls.jsonl");
    return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : [];
  };
}

/** The token the plan needs now. A person's approval without one accepts the fields the gate lists; one for another plan is refused. */
function waiverToken(ref: PlayRef, token = "0".repeat(64)): string {
  try {
    decideGate(t.f, ref, { gate: "A", decision: "approved", comment: "yes, proceed", waiveFieldBudget: token });
  } catch (e) {
    const msg = (e as Error).message;
    expect(msg).toContain("No prerequisites were created");
    const found = /--waive-field-budget ([a-f0-9]{64})/.exec(msg);
    expect(found).not.toBeNull();
    return found![1]!;
  }
  throw new Error("Gate approved without the current waiver");
}

test("Plan counts distinct new fields across entities, not existing fields or repeated declarations", () => {
  t = tempFactory({ gold: true });
  const dir = join(t.f.root, "plan");
  cpSync(join(SCRIPTED_DIR, "lookalikes", "plan"), dir, { recursive: true });
  const client = join(dir, ".greenware", "context", "client");
  mkdirSync(client, { recursive: true });
  dropOutputAudience(dir);
  const plan = (fields: typeof shared, fieldBudgetRequest?: string) => {
    write(join(dir, "prereqs.json"), { fields, fieldBudgetRequest });
    return validateStage("plan", dir, t.f.config, "acme/p");
  };
  const audiences = { companies: [{ id: "audseg_closedwon45d", name: "Closed won", description: null }] };
  expect(plan([...shared, ...five])).toEqual([]);
  expect(plan([...shared, ...five, { ...status, entityType: "people" }])).toEqual([]);
  expect(plan([...shared, ...six]).join(" ")).toContain("field budget 6/5");
  expect(plan([...shared, ...six], request)).toEqual([]);
  write(join(client, "workspace.json"), wsFacts({ audiences, fields: { companies: [{ name: six[5]!.name, dataType: "text", id: "audf_existing" }] } }));
  expect(plan([...shared, ...six])).toEqual([]);
  write(join(client, "resources.json"), { resources: [{ kind: "field", entityType: "companies", name: "[GREENWARE] Previous", play: "acme/p" }] });
  expect(plan([...shared, ...six]).join(" ")).toContain("field budget 6/5");
  write(join(client, "resources.json"), { resources: shared.map((s) => ({ kind: "field", entityType: "companies", name: s.name, play: "acme/p" })) });
  expect(plan([...shared, ...six])).toEqual([]);
  expect(shared.every((f) => isSharedLedgerField(f.name))).toBe(true);
  expect(isSharedLedgerField("[GREENWARE] Old Play Status")).toBe(false);
  expect(() => Prereqs.parse({ fields: [{ ...status, dataType: "number" }] })).toThrow(/requires data type text/);
  write(join(client, "workspace.json"), wsFacts({ audiences, fields: { companies: [{ name: five[0]!.name, dataType: "text", id: "audf_t" }, { name: five[1]!.name, dataType: "unknown", id: "audf_u" }] } }));
  write(join(client, "resources.json"), { resources: [] });
  expect(plan([{ ...five[0]!, dataType: "number" }, { ...five[1]!, dataType: "number" }]).join(" ")).toContain("data type clash: companies:[GREENWARE] Key 1 already exists as text, not number");
  expect(plan([{ ...five[0]!, dataType: "number" }, five[1]!]).join(" ")).toContain("data type clash");
  expect(plan([five[0]!, { ...five[1]!, dataType: "number" }])).toEqual([]);
  expect(plan([{ ...status, name: "[GREENWARE] first: payload_preview" }], request).join(" ")).toContain("in run outputs or the approved destination");
  expect(() => Prereqs.parse({ fields: shared, audiences: [{ entityType: "people", name: "[GREENWARE] Held", description: "held", filter: "field:[GREENWARE] Play Status=p:held:kill_switch_off" }] })).toThrow(/created by this plan on the same entity type/);
});

test("the Plan prompt states the configured field limit and the shared-field exemption, never a hard-coded five", () => {
  t = tempFactory({ gold: true });
  const play = createPlay(t.f, "acme", "lookalikes", { id: "limit" });
  const text = (limit: number) => {
    t.f.config.maxNewFieldsPerPlay = limit;
    return renderStagePrompt(t.f, loadPlay(t.f, play), "plan", []);
  };
  expect(text(7)).toContain("The budget is 7 new fields per play");
  expect(text(2)).toContain("The budget is 2 new fields per play");
  expect(text(2)).not.toContain("normal budget is five");
  expect(text(2)).toContain("shared ledger fields");
  expect(text(2)).toContain("[GREENWARE] <play-id>: Status");
});

test("a held or review audience on a shared ledger field is refused at Plan and at Gate A; the play's own status field is accepted", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("first");
  const dir = playDir(t.f, ref);
  const held = (filter: string) => ({ entityType: "companies", name: "[GREENWARE] first: HELD LIST", description: "live holds", role: "held", expectedCount: "0", filter });
  const own = [...shared, field("first: Status")];
  const plan = (fields: unknown[], filter: string) => {
    write(join(dir, "prereqs.json"), { fields, audiences: [held(filter)] });
    return validateStage("plan", dir, t.f.config, "acme/first").filter((m) => m.includes("shared field"));
  };
  const clobbered = plan(shared, "field:[GREENWARE] Play Status=first:held:kill_switch_off");
  expect(clobbered).toHaveLength(1);
  expect(clobbered[0]).toContain("[GREENWARE] first: Status");
  expect(plan(own, "field:[GREENWARE] first: Status=held:kill_switch_off")).toEqual([]);
  const calls = fakeWorkspace();
  write(join(dir, "prereqs.json"), { fields: shared, audiences: [held("field:[GREENWARE] Play Status=first:held:kill_switch_off")] });
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/shared field/);
  expect(calls().some((a) => a.includes("create"))).toBe(false);
});

test("doctor warns about approved plays whose held audience filters on a shared ledger field, and only those", async () => {
  t = tempFactory({ gold: true });
  fakeWorkspace();
  const audience = (filter: string) => ({ entityType: "companies", name: "[GREENWARE] HELD LIST", description: "live holds", filter });
  const legacy = await atGate("legacy");
  const current = await atGate("current");
  const early = await atGate("early");
  decideGate(t.f, legacy, { gate: "A", decision: "approved" });
  decideGate(t.f, current, { gate: "A", decision: "approved" });
  write(join(playDir(t.f, legacy), "prereqs.json"), { fields: shared, audiences: [audience("field:[GREENWARE] Play Status=legacy:held:kill_switch_off")] });
  write(join(playDir(t.f, early), "prereqs.json"), { fields: shared, audiences: [audience("field:[GREENWARE] Play Status=early:held:kill_switch_off")] });
  const checks = sharedStatusFilterChecks(t.f);
  expect(checks).toHaveLength(1);
  expect(checks[0]).toMatchObject({ name: "play acme/legacy", ok: null });
  expect(checks[0]!.fix).toContain('gw reopen acme/legacy --gate A --comment "Filter held and review audiences on [GREENWARE] legacy: Status"');
  expect(printDoctor(checks)).toBe(0);
}, 30_000);

test("two plays of one client hold their records in separate status fields", async () => {
  t = tempFactory({ gold: true });
  const calls = fakeWorkspace();
  const filters: string[] = [];
  for (const id of ["one", "two"]) {
    const ref = await atGate(id);
    write(join(playDir(t.f, ref), "prereqs.json"), {
      fields: [...shared, field(`${id}: Status`)],
      audiences: [{ entityType: "companies", name: `[GREENWARE] ${id}: HELD LIST`, description: "live holds", filter: `field:[GREENWARE] ${id}: Status=held:kill_switch_off` }],
    });
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
    const saved = calls().filter((a) => a[0] === "audiences" && a[1] === "create").at(-1)!;
    filters.push(JSON.parse(saved[saved.indexOf("--filter") + 1]!).items[0].key as string);
    expect(loadSetup(t.f, ref)!.fields[`[GREENWARE] ${id}: Status`]).toBe(filters.at(-1));
  }
  expect(new Set(filters).size).toBe(2);
  expect(calls().filter((a) => a[1] === "fields" && a[2] === "create")).toHaveLength(7);
}, 30_000);

test("a field budget waiver for another plan is refused before any creation, and a standing approval gives none; filters resolve on the correct entity", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("first");
  const dir = playDir(t.f, ref);
  const calls = fakeWorkspace();
  const statuses = ["companies", "people"].map((entityType) => field("first: Status", entityType));
  const over = [...shared, ...statuses, ...five.slice(0, 4)];
  const audiences = ["companies", "people"].map((entityType) => ({
    entityType, name: "[GREENWARE] first: HELD LIST", description: "live holds", filter: "field:[GREENWARE] first: Status=held:kill_switch_off",
  }));
  const pre = { fields: over, fieldBudgetRequest: request, audiences };
  write(join(dir, "prereqs.json"), { fields: over, audiences });
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/field budget 6\/5/);
  expect(calls().some((a) => a.includes("create"))).toBe(false);
  write(join(dir, "prereqs.json"), pre);
  savePlay(t.f, { ...loadPlay(t.f, ref), autoApprove: { gate: "A", by: "pat", at: "then", comment: "handle the replan" } });
  const beforeAuto = calls().length;
  expect(applyAutoApprove(t.f, ref)).toBe(false);
  expect(calls()).toHaveLength(beforeAuto);
  const token = waiverToken(ref);
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  expect(calls().some((a) => a.includes("create"))).toBe(false);
  pre.audiences[0]!.description = "a different prerequisite";
  write(join(dir, "prereqs.json"), pre);
  const current = waiverToken(ref, token);
  expect(current).not.toBe(token);
  expect(calls().some((a) => a.includes("create"))).toBe(false);
  for (const key of ["GW_STAGE", "GW_PLAY"]) {
    const previous = process.env[key];
    process.env[key] = key === "GW_STAGE" ? "plan" : "acme/first";
    try {
      expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", waiveFieldBudget: current })).toThrow("requires a person at the terminal");
    } finally {
      if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    }
  }
  expect(calls().some((a) => a.includes("create"))).toBe(false);
  decideGate(t.f, ref, { gate: "A", decision: "approved", by: "pat", waiveFieldBudget: current });
  expect(loadApproval(t.f, ref, "A")).toMatchObject({ by: "pat", fieldBudgetWaiver: { limit: 5, token: current } });
  expect(loadApproval(t.f, ref, "A")?.fieldBudgetWaiver?.newFields).toHaveLength(6);
  const setup = loadSetup(t.f, ref)!;
  const saves = calls().filter((a) => a[0] === "audiences" && a[1] === "create");
  expect(saves).toHaveLength(2);
  for (const a of saves) {
    const entity = a[a.indexOf("--entity-type") + 1];
    const id = setup.fields[`${entity}:[GREENWARE] first: Status`];
    expect(id).toBe(entity === "companies" ? "audf_5" : "audf_6");
    expect(JSON.parse(a[a.indexOf("--filter") + 1]!).items).toMatchObject([{ key: id, operator: "Equal", value: "held:kill_switch_off" }]);
  }
  expect(Object.values(setup.audiences).sort()).toEqual(["audseg_companies", "audseg_people"]);
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
  write(join(dir, "prereqs.json"), { ...pre, fields: over.slice(0, -1) });
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
}, 30_000);

test.each([
  [{ id: "audf_duplicate" }, /for both/],
  [{ id: " " }, /invalid field/],
  [{ entityType: "people" }, /did not match/],
  [{ name: "Unexpected" }, /did not match/],
  [{ dataType: "boolean" }, /did not match/],
] as const)("Clay field creation with incorrect metadata or reused id cannot approve: %j", async (overrides, error) => {
  t = tempFactory({ gold: true });
  const ref = await atGate("conflict");
  write(join(playDir(t.f, ref), "prereqs.json"), { fields: shared.slice(0, 2) });
  fakeWorkspace(overrides);
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(error);
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  expect(loadSetup(t.f, ref)).toBeNull();
});

test("catalog drift is rechecked across both entities before setup writes anything", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("drift");
  const dir = playDir(t.f, ref);
  const inventory = join(dir, ".greenware", "context", "client", "workspace.json");
  write(inventory, { audiences: { companies: [{ id: "audseg_closedwon45d", name: "Closed won", description: null }] }, fields: { companies: [{ id: "old", name: six[0]!.name, dataType: "text" }] } });
  write(join(dir, "prereqs.json"), { fields: [...shared, ...six] });
  dropOutputAudience(dir);
  expect(validateStage("plan", dir, t.f.config)).toEqual([]);
  const calls = fakeWorkspace();
  const ruling = "Plan limit: cap 25 -> 10";
  const expected = expectedReplan(dir, GATE_ARTIFACTS.A, ruling);
  writeFileSync(join(dir, "plan.md"), readFileSync(join(dir, "plan.md"), "utf8").replace("cap 25 per seed", "cap 10 per seed"));
  savePlay(t.f, { ...loadPlay(t.f, ref), autoApprove: { gate: "A", by: "pat", at: "then", comment: ruling, expected } });
  expect(applyAutoApprove(t.f, ref)).toBe(false);
  expect(loadPlay(t.f, ref).statusMessage).toContain("Field budget 6/5");
  expect(calls().some((a) => a.includes("create"))).toBe(false);
  write(join(dir, "prereqs.json"), { fields: [...shared, ...six], fieldBudgetRequest: request });
  write(join(t.f.root, "fields.json"), [{ id: "changed", name: six[0]!.name, entityType: "companies", dataType: "number" }]);
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/expected a single text field/);
  expect(calls().some((a) => a.includes("create"))).toBe(false);
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
});

test("a person's approval accepts the new fields the gate lists, and records which", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("listed");
  const dir = playDir(t.f, ref);
  fakeWorkspace();
  write(join(dir, "prereqs.json"), { fields: [...shared, ...six], fieldBudgetRequest: request });
  const list = gateAList(t.f, loadPlay(t.f, ref)).accepts;
  expect(list.map((x) => x.kind)).toEqual(["field_budget"]);
  expect(list[0]!.what).toContain(six[5]!.name);
  approveShown(t.f, ref);
  const approval = loadApproval(t.f, ref, "A")!;
  expect(approval.acceptedByYes).toEqual(list);
  expect(approval.fieldBudgetWaiver?.newFields.some((x) => x.includes(six[5]!.name))).toBe(true);
}, 30_000);

test("a second play reuses the first play's shared ledger ids, and a replan cannot reset its creation budget", async () => {
  t = tempFactory({ gold: true });
  const one = await atGate("one");
  const two = await atGate("two");
  const calls = fakeWorkspace();
  for (const ref of [one, two]) {
    write(join(playDir(t.f, ref), "prereqs.json"), { fields: ref === one ? [...shared, ...five] : shared });
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
  }
  expect(calls().filter((a) => a[1] === "fields" && a[2] === "create")).toHaveLength(10);
  expect(loadSetup(t.f, two)?.fields).toEqual(Object.fromEntries(shared.map((s) => [s.name, loadSetup(t.f, one)!.fields[s.name]!])));
  expect(new Set(Object.values(loadSetup(t.f, two)!.fields)).size).toBe(5);
  setStatus(t.f, loadPlay(t.f, one), "manual", "replan");
  reopenGate(t.f, one, { gate: "A", comment: "Add a sixth routing key.\nPlan limit: cap 25 -> 10", approve: true, asIs: true });
  const dir = playDir(t.f, one);
  const rerun = { name: "replan", async runStage() {
    write(join(dir, "prereqs.json"), { fields: [...shared, ...six], fieldBudgetRequest: request });
    statedByRecording(dir, "plan", loadPlay(t.f, one).idea);
    dropOutputAudience(dir);
    rewriteOutputs(dir, ["plan.md", "workflow.mmd"]);
    return { ok: true };
  } };
  await advance(t.f, one, { runner: rerun, maxSteps: 1 });
  expect(loadPlay(t.f, one)).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(isGateApproved(t.f, one, "A")).toBe(false);
  expect(waiverToken(one)).toHaveLength(64);
  expect(calls().filter((a) => a[1] === "fields" && a[2] === "create")).toHaveLength(10);
});
