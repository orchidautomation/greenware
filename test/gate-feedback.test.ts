import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { acceptFindings, advance, runCurrentStage } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { isGateApproved, loadApproval, reopenGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, setStatus } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { verifyRunEvidence } from "../src/core/verify-evidence.ts";
import { manageTestData } from "../src/core/test-data.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, callRecord, decideShown, fakeClayBin, rewriteOutputs, tempFactory, type TempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");

async function gateA(gold = true) {
  t = tempFactory({ gold });
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "gates" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  return ref;
}

test("Gate A shows the holdout it has no data for; a reason given there and one given at Gate B are separate signed decisions", async () => {
  const ref = await gateA(false);
  const dir = playDir(t.f, ref);
  expect(loadPlay(t.f, ref).statusMessage).toContain("gold/closed_won.csv");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: " " })).toThrow("--waive-gold");
  expect(existsSync(join(dir, "setup.json"))).toBe(false);
  expect(loadApproval(t.f, ref, "A")).toBeNull();
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "fix", to: "verify" })).toThrow("--to");
  const popup = (...answers: string[]) => gatesPopup(t.f, { asker: { question: async () => answers.shift() ?? null, close() {} } });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Pilot has no holdout labels" });
  expect(loadApproval(t.f, ref, "A")?.waiveGold).toBe("Pilot has no holdout labels");
  t.f.config.maxUnverifiedShare = 0.2;
  const b = await advance(t.f, ref, { runner: scripted });
  expect(b.statusMessage).toContain("--accept-unverified");
  expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", comment: "fine", ackNoStandards: true })).toThrow("1/4");
  expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: " ", ackNoStandards: true })).toThrow("--accept-unverified");
  const report = join(dir, "verification.json");
  const raw = readFileSync(report, "utf8");
  writeFileSync(report, raw.replace('"unverified"', '"passed"'));
  expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true })).toThrow("report");
  writeFileSync(report, raw);
  await popup("approve", "");
  expect(loadApproval(t.f, ref, "B")).toBeNull();
  await popup("approve", "Limited pilot with manual labels", "y");
  expect(loadApproval(t.f, ref, "B")).toBeNull();
  await popup("approve", "Limited pilot with manual labels", "yes", "no standards");
  expect(loadApproval(t.f, ref, "B")?.acceptUnverified).toBe("Limited pilot with manual labels");
}, 30_000);

test("reopening Gate A carries its gold waiver reason into the next gate and an empty waiver reuses it", async () => {
  const ref = await gateA(false);
  const reason = "Pilot cohort, no labels in the CRM";
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: reason });
  setStatus(t.f, loadPlay(t.f, ref), "blocked", "test stop");
  reopenGate(t.f, ref, { gate: "A", comment: "Plan the same audience with the pilot date" });
  expect(loadApproval(t.f, ref, "A")?.waiveGold).toBe(reason);
  const returned = await advance(t.f, ref, { runner: scripted });
  expect(returned).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(returned.statusMessage).toContain(`last reason: ${reason}`);
  // The words are the person's own, so using them again needs the same second yes (ORCHID-793).
  const reused = decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "", confirmed: [reason] });
  expect(reused.waiveGold).toBe(reason);
}, 30_000);

test("an empty Gate A gold waiver still fails when no prior reason exists", async () => {
  const ref = await gateA(false);
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "" })).toThrow(/no previous Gate A waiver reason/);
  expect(loadApproval(t.f, ref, "A")).toBeNull();
}, 30_000);

test("a Verify rejection captures dataset row IDs and refuses stale runs and missing named rows", async () => {
  const ref = await gateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner: scripted });
  const dir = playDir(t.f, ref);
  const file = join(dir, "verification.json");
  const old = JSON.parse(readFileSync(file, "utf8"));
  const wf = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8")).workflowId;
  const opts = { factory: t.f, client: loadClient(t.f, "acme"), play: ref, mode: "twin" as const, stage: "verify" as const };
  // The audience holds 3 records and Verify ran them all. A person adds the fourth: a row an agent typed never runs through a draft that could save it.
  expect(manageTestData(t.f, ref, { operation: "add", rows: JSON.stringify([{ inputs: { domain: "extra.example" } }]), confirmed: false }).exitCode).toBe(0);
  const rows = (clayx(["workflows", "test-data", "list", wf], opts).json as { data: { id: string }[] }).data.map((r) => r.id);
  const required = rows.at(-1)!;
  expect(old.runs.some((r: { rowId: string }) => r.rowId === required)).toBe(false);
  expect(() => decideGate(t.f, ref, { gate: "B", decision: "rejected", comment: "fix", to: "publish" })).toThrow("--to");
  decideGate(t.f, ref, { gate: "B", decision: "rejected", comment: "Rerun the added row end to end", to: "verify", rows: [required] });
  const stale: Runner = { name: "rescore", runStage: async () => ({ ok: true }) };
  let p = await runCurrentStage(t.f, ref, { runner: stale });
  expect(p.attempts.at(-1)?.testDataRows?.map((row) => row.id)).toEqual(rows);
  expect(p.attempts.at(-1)?.errors.join(" ")).toContain("since the latest gate feedback");
  const missing: Runner = { name: "miss-row", async runStage(ctx) {
    const result = await scripted.runStage(ctx);
    const fresh = JSON.parse(readFileSync(file, "utf8"));
    fresh.runs = fresh.runs.filter((r: { rowId: string }) => r.rowId !== required);
    writeFileSync(file, JSON.stringify(fresh));
    return result;
  } };
  p = await runCurrentStage(t.f, ref, { runner: missing });
  expect(p.status).toBe("manual");
  expect(p.attempts.at(-1)?.errors).toContain(`Gate feedback requires a fresh test run on row ${required}`);
  expect(() => acceptFindings(t.f, ref, { comment: "skip it" })).toThrow("valid unchanged report");
}, 30_000);

test("B rejections to Verify, Plan and Build share the same loop budget", async () => {
  const ref = await gateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, { gate: "B", decision: "rejected", comment: "Retest", to: "verify" });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "verify", buildLoops: 1 });
  const retested = await advance(t.f, ref, { runner: scripted });
  expect(retested.stage).toBe("gate_b");
  expect(retested.statusMessage).toContain('Build changed nothing in the draft since you said "Retest"');
  decideGate(t.f, ref, { gate: "B", decision: "rejected", comment: "Plan a smaller pilot", to: "plan" });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "plan", buildLoops: 2 });
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  expect((await advance(t.f, ref, { runner: scripted })).stage).toBe("gate_a");
  decideShown(t.f, ref, { gate: "A", decision: "approved" });
  expect((await advance(t.f, ref, { runner: scripted })).stage).toBe("gate_b");
  decideGate(t.f, ref, { gate: "B", decision: "rejected", comment: "Try again" });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "build", status: "ready", buildLoops: 3 }); // three loops are three rounds
  expect((await advance(t.f, ref, { runner: scripted })).stage).toBe("gate_b");
  decideGate(t.f, ref, { gate: "B", decision: "rejected", comment: "And again" });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "build", status: "manual", buildLoops: 3 }); // none left: stops for a person without taking a fourth
  expect(loadPlay(t.f, ref).statusMessage).toContain("gw retry acme/");
  expect(isGateApproved(t.f, ref, "B")).toBe(false);
}, 40_000);

test("Clay's run start time, row association and approved assertion path determine what counts", async () => {
  const ref = await gateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner: scripted });
  const dir = playDir(t.f, ref);
  const file = join(dir, "verification.json");
  const report = JSON.parse(readFileSync(file, "utf8"));
  const play = loadPlay(t.f, ref);
  report.verdicts[0].nodeId = report.verdicts[3].nodeId;
  writeFileSync(file, JSON.stringify(report));
  expect(await verifyRunEvidence(t.f, play)).toContainEqual(expect.stringContaining("contract's pathNode"));
  report.verdicts[0].rowIds = [report.runs[0].rowId, report.runs[0].rowId, report.runs[0].rowId];
  writeFileSync(file, JSON.stringify(report));
  expect(await verifyRunEvidence(t.f, play)).toContainEqual(expect.stringContaining("1 distinct verified real rows"));
  report.runs[0].rowId = "wfts_wrong";
  writeFileSync(file, JSON.stringify(report));
  expect(await verifyRunEvidence(t.f, play)).toContainEqual(expect.stringContaining("No matching test run"));
  const { workflowId: wf, snapshotId } = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8"));
  decideGate(t.f, ref, { gate: "B", decision: "rejected", comment: "Retest the late receipt", to: "verify" });
  const before = process.env.GW_CLAY_BIN;
  try {
    t.f.config.clay = "live";
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
  "workflows graph") echo '{"summary":{"workflowId":"${wf}","triggers":[{"id":"trigger"}],"edges":[]},"nodes":[{"id":"nd_1","name":"Score","nodeType":"code"}]}';;
  "workflows test-data") if [[ "$3" == run ]]; then echo '{"data":[{"row":{"id":"wfts_x"},"run":{"id":"wfr_late_receipt"}}]}'; else echo '{"data":[{"id":"wfts_x","origin":"record"}]}'; fi;;
  "workflows snapshots") echo '{"data":[{"id":"${snapshotId}"}]}';;
  "workflows estimate-credits") echo '{"estimatedCredits":{"data":1,"action":0,"hasFanOut":false}}';;
  "workflows runs") if [[ "$3" == list ]]; then echo '{"data":[{"runId":"wfr_late_receipt","workflowSnapshot":{"id":"${snapshotId}"}}]}'; else echo '{"workflow":{"id":"${wf}"},"runId":"wfr_late_receipt","startedAt":"2001-01-01T00:00:00Z","status":"completed","dataCreditsUsed":1,"actionCreditsUsed":0}'; fi;;`);
    const pending = loadPlay(t.f, ref);
    const r = clayx(["workflows", "test-data", "run", wf, "--rows", "wfts_x"], { factory: t.f, client: loadClient(t.f, "acme"), play: pending, mode: "live", stage: "verify" });
    expect([r.exitCode, r.stderr]).toEqual([0, ""]);
    report.runs = [{ rowId: "wfts_x", runId: "wfr_late_receipt" }];
    writeFileSync(file, JSON.stringify(report));
    expect(await verifyRunEvidence(t.f, pending)).toContainEqual(expect.stringContaining("wfr_late_receipt is stale"));
  } finally {
    if (before === undefined) delete process.env.GW_CLAY_BIN;
    else process.env.GW_CLAY_BIN = before;
  }
}, 30_000);

test("an unchanged draft fails Build after rejection, even when a write returned success", async () => {
  const ref = await gateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "build", comment: "Fix routing" });
  const same: Runner = { name: "no-change", async runStage(ctx) {
    const { workflowId, nodes } = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8"));
    const opts = { factory: t.f, client: loadClient(t.f, "acme"), play: ref, mode: "twin" as const, stage: "build" as const };
    expect(clayx(["workflows", "nodes", "update", workflowId, nodes[0].id, "--input", "{}"], opts).exitCode).toBe(0);
    clayx(["workflows", "nodes", "get", workflowId, nodes[0].id], opts);
    return { ok: true };
  } };
  const p = await advance(t.f, ref, { runner: same });
  expect(p).toMatchObject({ stage: "build", status: "manual", buildLoops: 1 });
  expect(p.statusMessage).toContain("No Clay changes since the last rejection");
}, 30_000);

test("a replan cannot create audiences or auto-approve a new field, and a validation retry revokes the ruling", async () => {
  const ref = await gateA();
  const dir = playDir(t.f, ref);
  const plan = join(dir, "plan.md");
  const original = readFileSync(plan, "utf8");
  const reject = () => decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Plan limit: cap 25 -> 10", approveReplan: true });
  reject();
  expect(clayx(["audiences", "create", "--name", "[GREENWARE] unapproved", "--entity-type", "companies"], {
    factory: t.f, client: loadClient(t.f, "acme"), stage: "plan", play: ref, mode: "twin",
  }).stderr).toContain("stage_permission_denied");
  const prereqs = join(dir, "prereqs.json");
  const before = readFileSync(prereqs, "utf8");
  const expanded = JSON.parse(before);
  expanded.fields.splice(-1, 1, { name: "[GREENWARE] New field", entityType: "companies", purpose: "out of scope", dataType: "text" });
  writeFileSync(prereqs, JSON.stringify(expanded));
  writeFileSync(plan, original.replace("cap 25 per seed", "cap 10 per seed"));
  const idle: Runner = { name: "plan", runStage: async (ctx) => (rewriteOutputs(ctx.dir, ["plan.md", "workflow.mmd", "prereqs.json"]), { ok: true }) };
  const held = await advance(t.f, ref, { runner: idle });
  expect(held).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(held.statusMessage).toContain("your --approve did not apply: Outside the ruling's scope: prereqs.json");
  expect(existsSync(join(dir, "setup.json"))).toBe(false);
  writeFileSync(prereqs, before);
  writeFileSync(plan, original);
  reject();
  writeFileSync(plan, "# Incomplete plan");
  expect((await runCurrentStage(t.f, ref, { runner: idle })).attempts.at(-1)?.outcome).toBe("flawed");
  writeFileSync(plan, original);
  expect(await advance(t.f, ref, { runner: idle })).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Plan limit: cap 25 -> 10", approveReplan: true });
  writeFileSync(plan, original.replace("cap 25 per seed", "cap 10 per seed"));
  expect(await runCurrentStage(t.f, ref, { runner: idle })).toMatchObject({ stage: "build", status: "ready" });
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
}, 30_000);

test("a replan reuses the last Gate A gold waiver instead of restating it", async () => {
  const ref = await gateA(false);
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Pilot has no holdout labels" });
  const blockedRunner: Runner = {
    name: "blocked-build",
    runStage: async (ctx) => {
      writeFileSync(join(ctx.dir, "blocked.json"), JSON.stringify({ blocked: true, kind: "environment", blockedReason: "Clay CLI is unavailable", personAction: "run gw doctor --fix" }));
      return { ok: true };
    },
  };
  expect((await advance(t.f, ref, { runner: blockedRunner, maxSteps: 1 })).status).toBe("blocked");
  reopenGate(t.f, ref, { gate: "A", comment: "Check the destination again" });
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "", confirmed: ["Pilot has no holdout labels"] });
  expect(loadApproval(t.f, ref, "A")!.waiveGold).toBe("Pilot has no holdout labels");
}, 30_000);

test("a human-approved workflow trigger run is recorded and Verify accepts the cited receipt in the twin", async () => {
  const ref = await gateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner: scripted });
  const wf = JSON.parse(readFileSync(join(playDir(t.f, ref), "snapshot.json"), "utf8")).workflowId as string;
  const opts = { factory: t.f, client: loadClient(t.f, "acme"), play: ref, mode: "twin" as const, stage: "verify" as const };
  const graph = clayx(["workflows", "graph", "get", wf], opts).json as { summary: { triggers: { id: string }[] } };
  const trigger = graph.summary.triggers[0]!.id;
  const rows = (clayx(["workflows", "test-data", "list", wf, "--trigger", trigger], opts).json as { data: { id: string; origin: string }[] }).data;
  const realRows = rows.filter((r) => r.origin === "record");
  injectFault(t.f.root, { command: "workflows test-data run", kind: "approval_required" });
  const held = manageTestData(t.f, ref, { operation: "run", rows: realRows.map((r) => r.id).join(","), trigger, confirmed: false });
  const approvalId = JSON.parse(held.stderr).error.details.actionApprovalRequestId as string;
  const approved = manageTestData(t.f, ref, { operation: "run", approvalId, confirmed: false });
  expect(approved.exitCode).toBe(0);
  const ledger = readFileSync(join(t.f.root, "clients", "acme", "ledger.jsonl"), "utf8").trim().split("\n").filter(callRecord).map((line) => JSON.parse(line));
  const receipt = ledger.at(-1)!.testRuns[0];
  const runId = receipt.runId as string;
  expect(receipt.rowId).toBe(realRows[0]!.id);
  expect(typeof runId).toBe("string");
  const verificationFile = join(playDir(t.f, ref), "verification.json");
  const verification = JSON.parse(readFileSync(verificationFile, "utf8"));
  const receipts = ledger.at(-1)!.testRuns as { rowId: string; runId: string }[];
  verification.runs = receipts.map(({ rowId, runId: id }) => ({ rowId, runId: id }));
  verification.realRecordsTested = realRows.length;
  writeFileSync(verificationFile, JSON.stringify(verification));
  expect(await verifyRunEvidence(t.f, loadPlay(t.f, ref))).toEqual([]);
}, 30_000);
