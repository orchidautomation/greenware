import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import known from "../src/clay/commands.json" with { type: "json" };
import { loadResources } from "../src/clay/resources.ts";
import { advance } from "../src/core/engine.ts";
import { clientDir, loadClient, saveClient } from "../src/core/factory.ts";
import { applyAutoApprove, GATE_ARTIFACTS, isGateApproved, loadApproval, reopenGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay, setStatus } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { expectedReplan } from "../src/core/replan.ts";
import { loadSetup } from "../src/core/setup.ts";
import { parseGolden, setStandard } from "../src/core/standards.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { callRecord, decideConfirmed as decideGate, type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_CLAY_BIN;
});

const runner = new ScriptedRunner("lookalikes");

async function atGateA(opts: { gold?: boolean } = { gold: true }): Promise<PlayRef> {
  t = tempFactory(opts);
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "lookalikes-01" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  return ref;
}

const file = (ref: PlayRef, name: string) => join(playDir(t.f, ref), name);
const feedback = (ref: PlayRef) => (existsSync(file(ref, "feedback")) ? readdirSync(file(ref, "feedback")) : []);
const creates = () => {
  const p = join(clientDir(t.f, "acme"), "ledger.jsonl");
  return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").filter((l) => callRecord(l) && l.includes('"create"')) : [];
};

/** A planner that applies "Plan limit: cap 25 -> 10" (the primitive changes) and either re-prices the plan or leaves the Estimate line. */
function limitPlanner(reprice: boolean, apply = true) {
  return {
    name: "limit",
    runStage: async (ctx: { dir: string; stage: string }) => {
      const r = await runner.runStage(ctx as never);
      if (ctx.stage !== "plan") return r;
      const p = join(ctx.dir, "plan.md");
      let text = readFileSync(p, "utf8");
      if (apply) text = text.replace("cap 25 per seed", "cap 10 per seed");
      if (reprice) text = text.replace(/^Estimate: .*$/m, "Estimate: 130 credits/run; 520 credits/month");
      writeFileSync(p, text);
      return r;
    },
  } as never;
}

test("GREE-13 #4 / GREE-16 #14: a workflow's Gate A approval is bound to the Clay mode and the pinned workspace", async () => {
  const ref = await atGateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved", by: "gtm" });
  expect(loadSetup(t.f, ref)).toMatchObject({ mode: "twin", workspaceId: "ws_demo" });
  expect(isGateApproved(t.f, ref, "A")).toBe(true);

  t.f.config.clay = "live";
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  t.f.config.clay = "twin";
  expect(isGateApproved(t.f, ref, "A")).toBe(true);

  saveClient(t.f, { ...loadClient(t.f, "acme"), clayWorkspaceId: "ws_other_client" });
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
});

test("GREE-12 note: requirements.json is part of what Gate A approved", async () => {
  const ref = await atGateA();
  expect(GATE_ARTIFACTS.A).toContain("requirements.json?");
  decideGate(t.f, ref, { gate: "A", decision: "approved", by: "gtm" });
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
  const requirements = JSON.parse(readFileSync(file(ref, "requirements.json"), "utf8"));
  writeFileSync(file(ref, "requirements.json"), JSON.stringify({ ...requirements, edited: true }));
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
});

test("GREE-13 #7: a standard added while the play waits at Gate A refuses the approval before anything is created", async () => {
  const ref = await atGateA();
  setStandard(t.f, "acme", { key: "icp.no_gov", rule: "Never surface government accounts", golden: [parseGolden("companies:101=excluded as government")], by: "sam" });
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/Client standards changed/);
  expect(loadSetup(t.f, ref)).toBeNull();
  expect(loadResources(t.f, loadClient(t.f, "acme"))).toEqual([]);
  expect(creates()).toEqual([]);
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
});

test("GREE-13 #7: a hand-edited contract at Gate A runs the Spec and Plan validators, and nothing is created or waived", async () => {
  const ref = await atGateA();
  const original = readFileSync(file(ref, "contract.json"), "utf8");
  const contract = JSON.parse(original);
  for (const a of contract.assertions) if (a.kind === "holdout") a.kind = "judgment";
  writeFileSync(file(ref, "contract.json"), JSON.stringify(contract));
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/Cannot approve the plan:/);
  expect(loadApproval(t.f, ref, "A")).toBeNull();
  expect(loadSetup(t.f, ref)).toBeNull();
  expect(creates()).toEqual([]);

  writeFileSync(file(ref, "contract.json"), original);
  writeFileSync(file(ref, "plan.md"), readFileSync(file(ref, "plan.md"), "utf8").replace(/^\| source \|.*\n/m, ""));
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/has no source audience/);
  expect(creates()).toEqual([]);
});

test("GREE-13 #3: a prose ruling can't be approved unseen, and says so before anything changes", async () => {
  const ref = await atGateA();
  const before = readFileSync(file(ref, "state.json"), "utf8");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", by: "sam", comment: "Wrong cap: use cap 10 per seed, and exclude agencies from the source cut", approveReplan: true })).toThrow(/Plan limit/);
  expect(readFileSync(file(ref, "state.json"), "utf8")).toBe(before);
  expect(feedback(ref)).toEqual([]);
});

test("GREE-13 #3: a standing --approve whose planner left the plan unchanged is declined, and the gate says why", async () => {
  const ref = await atGateA();
  decideGate(t.f, ref, { gate: "A", decision: "rejected", by: "sam", comment: "Plan limit: cap 25 -> 10", approveReplan: true });
  const p = await advance(t.f, ref, { runner, maxSteps: 1 });
  expect(p).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(p.autoApprove).toBeUndefined();
  expect(p.statusMessage).toContain("your --approve did not apply: Outside the ruling's scope: plan.md");
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
});

test("GREE-13 #3: a standing approval recorded for a prose ruling is declined when the artifacts are unchanged", async () => {
  const ref = await atGateA();
  const comment = "Wrong cap: use cap 10 per seed";
  savePlay(t.f, { ...loadPlay(t.f, ref), autoApprove: { gate: "A", by: "sam", at: new Date().toISOString(), comment, expected: expectedReplan(playDir(t.f, ref), GATE_ARTIFACTS.A, comment) } });
  expect(applyAutoApprove(t.f, ref)).toBe(false);
  const p = loadPlay(t.f, ref);
  expect(p.autoApprove).toBeUndefined();
  expect(p.stage).toBe("gate_a");
  expect(p.statusMessage).toContain("which only you can decide");
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
});

test("GREE-13 #17: a Plan limit also covers the plan's Estimate line, re-priced or not", async () => {
  for (const reprice of [true, false]) {
    const ref = await atGateA();
    decideGate(t.f, ref, { gate: "A", decision: "rejected", by: "sam", comment: "Plan limit: cap 25 -> 10", approveReplan: true });
    const p = await advance(t.f, ref, { runner: limitPlanner(reprice), maxSteps: 1 });
    expect(p.stage).toBe("build");
    expect(isGateApproved(t.f, ref, "A")).toBe(true);
    t.cleanup();
  }
});

test("GREE-13 #17: re-pricing alone, without the limit's own change, is still out of scope", async () => {
  const ref = await atGateA();
  decideGate(t.f, ref, { gate: "A", decision: "rejected", by: "sam", comment: "Plan limit: cap 25 -> 10", approveReplan: true });
  const p = await advance(t.f, ref, { runner: limitPlanner(true, false), maxSteps: 1 });
  expect(p.stage).toBe("gate_a");
  expect(p.statusMessage).toContain("Outside the ruling's scope: plan.md");
});

test("GREE-13 #15: --approve is refused up front when it can't apply", async () => {
  const noGold = await atGateA({ gold: false });
  expect(() => decideGate(t.f, noGold, { gate: "A", decision: "rejected", comment: "Plan limit: cap 25 -> 10", approveReplan: true })).toThrow(/gold data is missing/);
  expect(loadPlay(t.f, noGold).stage).toBe("gate_a");
  t.cleanup();

  const ref = await atGateA();
  const prereqs = JSON.parse(readFileSync(file(ref, "prereqs.json"), "utf8"));
  writeFileSync(file(ref, "prereqs.json"), JSON.stringify({ ...prereqs, fieldBudgetRequest: "two more fields" }));
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Plan limit: cap 25 -> 10", approveReplan: true })).toThrow(/field budget waiver/);
  expect(loadPlay(t.f, ref).stage).toBe("gate_a");
});

test("GREE-13 #15: reopen --approve is refused when the gate's approval is already void, and changes nothing", async () => {
  const ref = await atGateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved", by: "sam" });
  writeFileSync(file(ref, "plan.md"), readFileSync(file(ref, "plan.md"), "utf8") + "\n- typo fix after approval\n");
  setStatus(t.f, loadPlay(t.f, ref), "manual", "Needs a human: A2");
  const before = readFileSync(file(ref, "state.json"), "utf8");
  expect(() => reopenGate(t.f, ref, { gate: "A", comment: "Plan limit: cap 25 -> 10", approve: true })).toThrow(/no longer covers the current artifacts/);
  expect(readFileSync(file(ref, "state.json"), "utf8")).toBe(before);
  expect(feedback(ref)).toEqual([]);
});

const FAKE_CLAY = [
  "#!/usr/bin/env bun",
  'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
  "const args = process.argv.slice(2);",
  'if (args[0] === "--version") { console.log("VERSION"); process.exit(0); }',
  'const flag = (name) => args[args.indexOf("--" + name) + 1];',
  "const dir = ROOT;",
  'const read = (n) => existsSync(dir + "/" + n) ? JSON.parse(readFileSync(dir + "/" + n, "utf8")) : [];',
  'const fields = read("fields.json"), audiences = read("audiences.json");',
  'const key = args.slice(0, 3).join(" ");',
  'if (existsSync(dir + "/down") && key === "audiences fields list") { console.error(JSON.stringify({ error: { code: "network_error", message: "ECONNRESET" } })); process.exit(5); }',
  'const entityType = flag("entity-type");',
  "let result = {};",
  'if (key === "audiences fields list") result = { data: fields.filter((f) => f.entityType === entityType) };',
  'if (key === "audiences fields create") { result = { id: "audf_" + fields.length, name: flag("name"), entityType, dataType: flag("data-type") }; fields.push(result); writeFileSync(dir + "/fields.json", JSON.stringify(fields)); }',
  'if (args[0] === "audiences" && args[1] === "list") result = { data: audiences.filter((a) => a.entityType === entityType) };',
  'if (args[0] === "audiences" && args[1] === "create") { result = { id: "audseg_" + audiences.length, name: flag("name"), entityType, filter: JSON.parse(flag("filter")) }; audiences.push(result); writeFileSync(dir + "/audiences.json", JSON.stringify(audiences)); }',
  'if (args[0] === "audiences" && args[1] === "get") result = audiences.find((a) => a.id === args[2]) ?? {};',
  'if (args[0] === "audiences" && args[1] === "records") result = { count: 0 };',
  'console.log(JSON.stringify({ workspace: { id: "ws_demo" }, ...result }));',
].join("\n");

/** A stateful fake clay in live mode that answers "unavailable" (a network error, exit 5) to the first Gate A read while a "down" file exists. */
function fakeClay() {
  const bin = join(t.f.root, "fake-clay");
  writeFileSync(bin, FAKE_CLAY.replace("VERSION", known.version).replace("ROOT", JSON.stringify(t.f.root)));
  chmodSync(bin, 0o755);
  process.env.GW_CLAY_BIN = bin;
  t.f.config.clay = "live";
}

test("GREE-13 #15: a transient Clay error leaves the standing --approve in place, and gw run applies it once Clay answers", async () => {
  const ref = await atGateA();
  fakeClay();
  writeFileSync(join(t.f.root, "down"), "1");
  decideGate(t.f, ref, { gate: "A", decision: "rejected", by: "sam", comment: "Plan limit: cap 25 -> 10", approveReplan: true });
  const held = await advance(t.f, ref, { runner: limitPlanner(true), maxSteps: 1 });
  expect(held).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(held.autoApprove).toMatchObject({ by: "sam", comment: "Plan limit: cap 25 -> 10" });
  expect(held.statusMessage).toContain("Clay was unavailable while applying your --approve");
  expect(isGateApproved(t.f, ref, "A")).toBe(false);

  rmSync(join(t.f.root, "down"));
  const done = await advance(t.f, ref, { runner });
  expect(done.stage).toBe("build");
  expect(done.autoApprove).toBeUndefined();
  expect(loadApproval(t.f, ref, "A")).toMatchObject({ decision: "approved", by: "sam" });
  expect(loadSetup(t.f, ref)).toMatchObject({ mode: "live", workspaceId: "ws_demo" });
}, 30_000);
