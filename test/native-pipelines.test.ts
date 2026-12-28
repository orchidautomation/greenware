import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runPersonAction } from "../src/core/actions.ts";
import { runPublish } from "../src/core/checks.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { isGateApproved, reopenGate } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { pipelineFor } from "../src/core/pipeline.ts";
import { setStandard } from "../src/core/standards.ts";
import { stageCells } from "../src/cli/board.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideRead as decideGate, tempFactory, type TempFactory, wsFacts, callRecord } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

let t: TempFactory;
afterEach(() => t?.cleanup());

function gw(kind: string, ...args: string[]) {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], {
    env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_RUNNER: "scripted", GW_SCENARIO: kind, GW_NO_UPDATE_CHECK: "1" },
  });
  expect(r.exitCode, `${r.stdout.toString()}\n${r.stderr.toString()}`).toBe(0);
  return r.stdout.toString();
}

test("gw saves the counted segment only at explicit Gate A, including after a revision", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "Save a segment of existing companies", { id: "segment-01" });
  const name = "acme/segment-01";
  const dir = playDir(t.f, ref);
  gw("segment", "run", name);
  const show = JSON.parse(gw("segment", "show", name, "--json"));
  expect(show).toMatchObject({ deliverable: "segment", stage: "gate_a", status: "gate", next: { review: ["spec.md", "segment.json", "segment-count.json"] } });
  expect(existsSync(join(dir, "segment-saved.json"))).toBe(false);
  expect(stageCells(loadPlay(t.f, ref))).toEqual(["✓", "–", "–", "✓", "–", "⛨", "–", "–", "–", "–", "–", "–"]);
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Revise", approveReplan: true })).toThrow(/explicit approval/);
  unlinkSync(join(dir, "segment-count.json"));
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/segment-count.json is missing/);
  gw("segment", "reject", name, "--gate", "A", "--comment", "Review the filter again", "--no-run");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "spec", status: "ready" });
  gw("segment", "run", name);
  gw("segment", "show", name);
  gw("segment", "approve", name, "--gate", "A");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "done" });
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
  expect(JSON.parse(readFileSync(join(dir, "segment-saved.json"), "utf8")).id).toBeTruthy();
  expect(existsSync(join(dir, "build.json"))).toBe(false);
}, 30_000);

test("gw publishes the tested group after explicit Gate B, without publishing its parent", () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "Create a reusable domain-normalization function", { id: "function-01" });
  const name = "acme/function-01";
  const dir = playDir(t.f, ref);
  writeFileSync(join(t.f.root, "clients/acme/workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: false })));
  gw("function", "run", name);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  gw("function", "show", name);
  gw("function", "approve", name, "--gate", "A");
  const show = JSON.parse(gw("function", "show", name, "--json"));
  expect(show).toMatchObject({ deliverable: "function", stage: "gate_b", status: "gate" });
  expect(show.next.review).toContain("build.json");
  expect(existsSync(join(dir, "published.json"))).toBe(false);
  expect(loadPlay(t.f, ref).attempts.map((a) => a.stage)).toEqual(["decompose", "spec", "build", "verify"]);
  gw("function", "approve", name, "--gate", "B", "--accept-unverified", "Accepted without confirmation on real records: A3");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "publish", status: "done" });
  const out = JSON.parse(readFileSync(join(dir, "published.json"), "utf8"));
  expect(out.functionId).toBeTruthy();
  expect(out.functionId).not.toBe(out.sourceWorkflowId);
  expect(readFileSync(join(t.f.root, "clients/acme/ledger.jsonl"), "utf8")).not.toContain('"args":["workflows","publish"');
}, 30_000);

test("native specs retry and then stop when they omit a client standard", async () => {
  t = tempFactory();
  setStandard(t.f, "acme", { key: "domain.format", rule: "Trim and lowercase domains" });
  for (const kind of ["function", "segment"]) {
    const ref = createPlay(t.f, "acme", kind);
    const p = await advance(t.f, ref, { runner: new ScriptedRunner(kind) });
    expect(p).toMatchObject({ stage: "spec", status: "manual", deliverable: kind });
    expect(p.attempts.slice(-2).map((a) => a.outcome)).toEqual(["flawed", "flawed"]);
    expect(p.statusMessage).toContain("Standards");
    expect(() => resetForRetry(t.f, ref, "clarify")).toThrow(`--from clarify isn't a stage of a ${kind} play`);
  }
});

test("function Gate A is bound to its spec and reopens at Spec, not Plan", async () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "reusable function");
  const runner = new ScriptedRunner("function");
  await advance(t.f, ref, { runner });
  expect(runPersonAction(t.f, ref, ["workflows", "groups", "publish-as-function", "wf_demo", "grp_demo"], true).stderr).toContain("function_publish_denied");
  const contract = join(playDir(t.f, ref), "contract.json");
  const good = readFileSync(contract, "utf8");
  writeFileSync(contract, "{}");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/Cannot approve the function contract/);
  writeFileSync(contract, good);
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  t.f.config.clay = "live";
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  t.f.config.clay = "twin";
  appendFileSync(join(playDir(t.f, ref), "spec.md"), "\nChange the function's interface.");
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  expect((await advance(t.f, ref, { runner })).status).toBe("blocked");
  expect(() => reopenGate(t.f, ref, { gate: "A", comment: "Confirm interface", approve: true })).toThrow(/explicit approval/);
  reopenGate(t.f, ref, { gate: "A", comment: "Confirm interface" });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "spec", status: "ready" });
});

test("a signed state from before native routes still uses all workflow stages", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "An existing workflow");
  const path = join(playDir(t.f, ref), "state.json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  delete state.deliverable;
  writeFileSync(path, JSON.stringify(signRecord(t.f.root, state)));
  expect(loadPlay(t.f, ref).deliverable).toBe("workflow");
  expect(pipelineFor(loadPlay(t.f, ref).deliverable).map((s) => s.id)).toEqual([
    "decompose", "clarify", "research", "spec", "plan", "gate_a", "build", "verify", "audit", "gate_b", "publish", "document",
  ]);
});

test("gw runs a routine play to done: the tested group is published as a function and registered once as a routine", () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "Let ops run domain normalization on a list", { id: "routine-01" });
  const name = "acme/routine-01";
  const dir = playDir(t.f, ref);
  writeFileSync(join(t.f.root, "clients/acme/workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: false })));
  gw("routine", "run", name);
  const atA = JSON.parse(gw("routine", "show", name, "--json"));
  expect(atA).toMatchObject({ deliverable: "routine", stage: "gate_a", status: "gate", next: { review: ["spec.md", "contract.json", "routine.json"] } });
  expect(atA.statusMessage).toContain("routine.json");
  gw("routine", "show", name);
  gw("routine", "approve", name, "--gate", "A");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  expect(loadPlay(t.f, ref).statusMessage).toContain("registering it as a routine");
  expect(runPersonAction(t.f, ref, ["routines", "create", "workflow", "wf_demo", "--name", "Normalize domains"], true).stderr).toContain("routine_register_denied");
  gw("routine", "show", name);
  gw("routine", "approve", name, "--gate", "B", "--accept-unverified", "Accepted without confirmation on real records: A3");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "publish", status: "done", deliverable: "routine" });
  const out = JSON.parse(readFileSync(join(dir, "published.json"), "utf8"));
  expect(out).toMatchObject({ deliverable: "routine", routineId: `workflow:${out.functionId}`, routineName: "Normalize domains" });
  expect(out.functionId).not.toBe(out.sourceWorkflowId);
  const ledger = readFileSync(join(t.f.root, "clients/acme/ledger.jsonl"), "utf8").trim().split("\n").filter(callRecord).map((l) => JSON.parse(l));
  expect(ledger.filter((e) => e.args[0] === "routines" && e.args[1] === "create" && e.exitCode === 0).map((e) => e.stage)).toEqual(["publish"]);
  savePlay(t.f, { ...loadPlay(t.f, ref), status: "running" });
  expect(runPublish(t.f, loadPlay(t.f, ref))).toMatchObject({ ok: true });
  const creates = readFileSync(join(t.f.root, "clients/acme/ledger.jsonl"), "utf8").trim().split("\n").filter(callRecord).map((l) => JSON.parse(l))
    .filter((e) => e.args[0] === "routines" && e.args[1] === "create");
  expect(creates.map((e) => [e.stage, e.exitCode])).toEqual([["human", 77], ["publish", 0]]);
  expect(ledger.some((e) => e.args[0] === "workflows" && e.args[1] === "publish")).toBe(false);
  expect(loadPlay(t.f, ref).attempts.map((a) => a.stage)).toEqual(["decompose", "spec", "build", "verify"]);
}, 30_000);

test("gw runs a one-off search play to done: sized before Gate A, paged once after it, with no Clay writes", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "Find financial services companies in the US and Canada", { id: "search-01" });
  const name = "acme/search-01";
  const dir = playDir(t.f, ref);
  gw("search", "run", name);
  const atA = JSON.parse(gw("search", "show", name, "--json"));
  expect(atA).toMatchObject({ deliverable: "one_off_search", stage: "gate_a", status: "gate", next: { review: ["spec.md", "search.json", "search-size.json"] } });
  expect(atA.statusMessage).toContain("for up to 50 records (preview count 3");
  expect(JSON.parse(readFileSync(join(dir, "search-size.json"), "utf8"))).toMatchObject({ totalCount: 3, mac: expect.any(String) });
  expect(existsSync(join(dir, "deliverables", "results.json"))).toBe(false);
  expect(stageCells(loadPlay(t.f, ref))).toEqual(["✓", "–", "–", "✓", "–", "⛨", "–", "–", "–", "–", " ", "–"]);
  gw("search", "show", name);
  gw("search", "approve", name, "--gate", "A");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "publish", status: "done" });
  const results = JSON.parse(readFileSync(join(dir, "deliverables", "results.json"), "utf8"));
  expect(results).toMatchObject({ entityType: "companies", count: 3, maxResults: 50, stoppedBecause: "no_more_results" });
  expect(results.records.map((r: { domain: string }) => r.domain)).toEqual(["northwindpay.example", "lumenledger.example", "fernwood.example"]);
  expect(readFileSync(join(dir, "deliverables", "results.csv"), "utf8").split("\n")[0]).toContain("clay_company_id");
  expect(JSON.parse(readFileSync(join(dir, "published.json"), "utf8"))).toMatchObject({ deliverable: "one_off_search", count: 3 });
  const ledger = readFileSync(join(t.f.root, "clients/acme/ledger.jsonl"), "utf8").trim().split("\n").filter(callRecord).map((l) => JSON.parse(l));
  expect([...new Set(ledger.map((e) => e.class))].sort()).toEqual(["read", "sizing", "spend"]); // read: the client's workspace facts, collected before the first stage
  expect(ledger.filter((e) => e.class === "spend").map((e) => [e.stage, e.args.slice(0, 3).join(" ")])).toEqual([["publish", "searches query-mode run"], ["publish", "searches query-mode run"]]);
  expect(JSON.parse(gw("search", "show", name, "--json")).next.reason).toContain("results.json");
}, 30_000);

test("retry --from a stage the route doesn't have names the stages it does have", async () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "Let ops run domain normalization on a list", { id: "routine-02" });
  await advance(t.f, ref, { runner: new ScriptedRunner("routine") });
  const { stopPlay } = await import("../src/core/engine.ts");
  stopPlay(t.f, ref, { comment: "client wants to rethink the inputs" });
  // It used to say "--from must be gate_a or an earlier stage": research isn't later, it doesn't exist here.
  expect(() => resetForRetry(t.f, ref, "research")).toThrow("--from research isn't a stage of a routine play; it runs decompose, spec, build, verify");
  expect(() => resetForRetry(t.f, ref, "verify")).toThrow("--from must be gate_a or an earlier stage");
  expect(resetForRetry(t.f, ref, "spec")).toMatchObject({ stage: "spec", status: "ready" });
});
