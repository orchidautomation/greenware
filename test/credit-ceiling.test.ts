import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { decideGate } from "../src/core/gates.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { clayx, EXIT_BUDGET, EXIT_DENIED } from "../src/clay/clayx.ts";
import { addResource } from "../src/clay/resources.ts";
import { gateCreditWarning } from "../src/core/checks.ts";
import { loadClient } from "../src/core/factory.ts";
import { manageTestData } from "../src/core/test-data.ts";
import { createPlay, loadPlay, playDir, refString, savePlay } from "../src/core/play.ts";
import { showJson } from "../src/cli/views.ts";
import { fakeClayBin, tempFactory, type TempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_CLAY_BIN;
});

const errorOf = (r: { stderr: string }) => (JSON.parse(r.stderr.trim()) as { error: { code: string; message: string; details?: Record<string, unknown> } }).error;
const json = (r: { json?: unknown }) => r.json as Record<string, any>;

/** A twin play with a draft of three agent nodes (priced by the twin), and its seeded test rows. */
function twinDraft() {
  t = tempFactory();
  const client = loadClient(t.f, "acme");
  const play = createPlay(t.f, "acme", "Budget probe");
  const build = { factory: t.f, client, play, stage: "build" as const, mode: "twin" as const };
  const verify = { ...build, stage: "verify" as const };
  const wf: string = json(clayx(["workflows", "create", "--name", "Probe"], build)).id;
  let prev: string = json(clayx(["workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}'], build)).workflowNodeId;
  const nodes: string[] = [];
  for (const name of ["A", "B", "C"]) {
    prev = json(clayx(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "agent", name, agentPrompt: "x", incomingEdges: [{ sourceNode: prev }] })], build)).nodeId;
    nodes.push(prev);
  }
  const c = json(clayx(["workflows", "estimate-credits", wf], build)).estimatedCredits as { data: number; action: number };
  const perRun = c.data + c.action;
  const rows: string[] = json(clayx(["workflows", "test-data", "seed", wf], verify)).data.map((r: { id: string }) => r.id);
  const run = (ids: string[], o = verify) => clayx(["workflows", "test-data", "run", wf, "--rows", ids.join(",")], o);
  const spent = () => loadPlay(t.f, play).spend.actualCredits;
  const runCount = () => Object.keys(JSON.parse(readFileSync(join(t.f.root, ".greenware", "twin", "state.json"), "utf8")).runs).length;
  return { client, play, build, verify, wf, nodes, perRun, rows, run, spent, runCount };
}

test("a Verify test run whose estimate could cross the cap is refused before Clay starts it (GREE-16 #1, GREE-13 #9)", () => {
  const d = twinDraft();
  expect(d.rows.length).toBeGreaterThan(1);
  t.f.config.maxCreditsPerPlay = d.perRun * d.rows.length - 1;
  const r = d.run(d.rows);
  expect(r.exitCode).toBe(EXIT_BUDGET);
  expect(errorOf(r).code).toBe("budget_would_exceed");
  expect(d.runCount()).toBe(0);
  expect(d.spent()).toBe(0);
  t.f.config.maxCreditsPerPlay = d.perRun * d.rows.length;
  expect(d.run(d.rows).exitCode).toBe(0);
  expect(d.spent()).toBe(d.perRun * d.rows.length);
  expect(d.run([d.rows[0]!]).exitCode).toBe(EXIT_BUDGET);
  expect(d.spent()).toBeLessThanOrEqual(t.f.config.maxCreditsPerPlay);
});

test("calls whose run count is unbounded are refused, and a bounded one is priced (GREE-16 #1)", () => {
  const d = twinDraft();
  const verify = d.verify;
  const refused = (args: string[]) => {
    const r = clayx(args, verify);
    expect(r.exitCode).toBe(EXIT_BUDGET);
    expect(errorOf(r).code).toBe("budget_unbounded");
    expect(errorOf(r).details?.retryable).toBe(true);
  };
  refused(["workflows", "test-data", "run", d.wf, "--all"]);
  refused(["workflows", "test-data", "run", d.wf]);
  refused(["workflows", "runs", "test", d.wf, "--audience-segment", "audseg_1", "--record-ids", Array.from({ length: 10000 }, (_, i) => String(8000 + i)).join(",")]);
  refused(["workflows", "runs", "test", d.wf, "--trigger", "trg_1"]);
  refused(["workflows", "runs", "test", d.wf, "--audience-segment", "audseg_1"]);
  refused(["workflows", "runs", "rerun", d.wf]);
  // ORCHID-231: Clay's --limit bounds only audience members, not a Find leads or CSV source trigger; --replay
  // re-runs every record a source found; --live runs the published version, which the draft's estimate doesn't price.
  refused(["workflows", "runs", "test", d.wf, "--trigger", "trg_1", "--limit", "2"]);
  refused(["workflows", "runs", "test", d.wf, "--trigger", "trg_1", "--limit", "1", "--replay"]);
  refused(["workflows", "runs", "test", d.wf, "--inputs", "{}", "--live"]);
  refused(["workflows", "runs", "test", d.wf, "--audience-segment", "audseg_1", "--limit", "1", "--live"]);
  // Clay CLI 1.32: nodes test --from-here runs the node's downstream path from a source run's saved results, so it needs
  // --source-run and no --inputs. A path through agent nodes with no recorded tool is refused: Greenware can't tell
  // what they reach (the priced path is in test/per-node-tests.test.ts).
  refused(["workflows", "nodes", "test", d.wf, d.nodes[0]!, "--from-here"]);
  refused(["workflows", "nodes", "test", d.wf, d.nodes[0]!, "--source-run", "wfr_1", "--inputs", "{}", "--from-here"]);
  const fromHere = ["workflows", "nodes", "test", d.wf, d.nodes[0]!, "--source-run", "wfr_1", "--from-here"];
  for (const o of [verify, d.build]) {
    const r = clayx(fromHere, o);
    expect([r.exitCode, errorOf(r).code]).toEqual([EXIT_DENIED, "downstream_writes_outside"]);
  }
  expect(d.runCount()).toBe(0);
  const bounded = clayx(["workflows", "runs", "test", d.wf, "--audience-segment", "audseg_1", "--limit", "2"], verify);
  expect(errorOf(bounded).code).toBe("twin_unsupported");
  t.f.config.maxCreditsPerPlay = d.perRun;
  expect(errorOf(clayx(["workflows", "runs", "test", d.wf, "--audience-segment", "audseg_1", "--limit", "2"], verify)).code).toBe("budget_would_exceed");
});

test("unfinished runs count at their estimate, so a second call can't start before the first settles (GREE-16 failure r1)", () => {
  const d = twinDraft();
  t.f.config.maxCreditsPerPlay = d.perRun * d.rows.length * 1.5;
  expect(d.run(d.rows).exitCode).toBe(0);
  const state = join(t.f.root, ".greenware", "twin", "state.json");
  const twin = JSON.parse(readFileSync(state, "utf8"));
  for (const run of Object.values(twin.runs) as { status: string; dataCreditsUsed: number; actionCreditsUsed: number }[]) Object.assign(run, { status: "running", dataCreditsUsed: 0, actionCreditsUsed: 0 });
  writeFileSync(state, JSON.stringify(twin));
  loadPlay(t.f, d.play);
  savePlay(t.f, { ...loadPlay(t.f, d.play), spend: { ...loadPlay(t.f, d.play).spend, actualCredits: 0, countedRuns: [] } });
  const second = d.run(d.rows);
  expect(second.exitCode).toBe(EXIT_BUDGET);
  expect(errorOf(second).message).toContain("unfinished");
  expect(d.runCount()).toBe(d.rows.length);
  twin.runs = Object.fromEntries(Object.entries(twin.runs).map(([id, run]) => [id, { ...(run as object), status: "paused" }]));
  writeFileSync(state, JSON.stringify(twin));
  expect(d.run(d.rows).exitCode).toBe(EXIT_BUDGET);
});

test("metering that fails closes the ceiling instead of opening it (GREE-16 #1: runs list rate-limited)", () => {
  t = tempFactory();
  const client = loadClient(t.f, "acme");
  const play = createPlay(t.f, "acme", "Budget probe");
  addResource(t.f, client, { kind: "workflow", id: "wf_mine", name: "draft", createdAt: "x", stage: "build", play: refString(play), workspaceId: "ws_demo", mode: "live" });
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
  "workflows estimate-credits") echo '{"estimatedCredits":{"data":1,"action":0,"hasFanOut":false}}';;
  "workflows test-data") echo '{"data":[{"row":{"id":"wfts_a"},"run":{"id":"wfr_1"}}]}';;
  "workflows runs")
    if [[ "$3" = list ]]; then echo '{"error":{"code":"rate_limited","message":"slow down"}}' >&2; exit 4; fi
    echo '{"error":{"code":"rate_limited","message":"slow down"}}' >&2; exit 4;;
`);
  const o = { factory: t.f, client, play, stage: "verify" as const, mode: "live" as const };
  const r = clayx(["workflows", "test-data", "run", "wf_mine", "--rows", "wfts_a"], o);
  expect(r.exitCode).toBe(EXIT_BUDGET);
  expect(errorOf(r).code).toBe("budget_unverifiable");
  expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8")).not.toContain("workflows test-data run");
});

test("a graph whose estimate is only a per-item floor can't be priced, so its test runs are refused", () => {
  const d = twinDraft();
  clayx(["workflows", "nodes", "create", d.wf, "--input", JSON.stringify({ nodeType: "repeat", name: "Each", incomingEdges: [{ sourceNode: d.nodes.at(-1) }] })], d.build);
  const r = d.run([d.rows[0]!]);
  expect(r.exitCode).toBe(EXIT_BUDGET);
  expect(errorOf(r).code).toBe("budget_unverifiable");
  expect(d.runCount()).toBe(0);
});

test("during the go-live pass no spend call runs, for Build, Verify or a person (GREE-16 #2)", () => {
  const d = twinDraft();
  const goLive = (applying: boolean) => savePlay(t.f, { ...loadPlay(t.f, d.play), goLive: applying ? "applying" : "done" });
  goLive(true);
  const denied = (r: ReturnType<typeof clayx>) => {
    expect(r.exitCode).toBe(EXIT_DENIED);
    expect(errorOf(r).code).toBe("go_live_no_spend");
  };
  denied(d.run(d.rows));
  denied(manageTestData(t.f, d.play, { operation: "run", rows: d.rows[0]!, confirmed: false }));
  denied(clayx(["workflows", "nodes", "test", d.wf, d.nodes[0]!, "--inputs", "{}"], d.build));
  denied(clayx(["workflows", "test-data", "seed", d.wf], d.verify));
  expect(d.runCount()).toBe(0);
  expect(clayx(["workflows", "graph", "get", d.wf], d.verify).exitCode).toBe(0);
  expect(clayx(["workflows", "test-data", "run", d.wf, "--rows", d.rows[0]!, "--help"], d.verify).exitCode).toBe(0);
  goLive(false);
  expect(d.run([d.rows[0]!]).exitCode).toBe(0);
});

test("a Build node test whose run pauses settles for Build, so later node tests aren't blocked (GREE-16 #18)", () => {
  t = tempFactory();
  const client = loadClient(t.f, "acme");
  const play = createPlay(t.f, "acme", "Paused probe");
  addResource(t.f, client, { kind: "workflow", id: "wf_mine", name: "draft", createdAt: "x", stage: "build", play: refString(play), workspaceId: "ws_demo", mode: "live" });
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
  "workflows estimate-credits") echo '{"estimatedCredits":{"data":1,"action":0,"hasFanOut":false}}';;
  "workflows get") echo '{"id":"wf_mine","publishedSnapshotId":null}';;
  "workflows nodes") echo '{"runId":"wfr_p1"}';;
  "workflows runs")
    if [[ "$3" = list ]]; then echo '{"data":[{"runId":"wfr_p1","status":"paused"}]}';
    else echo '{"runId":"wfr_p1","workflow":{"id":"wf_mine"},"status":"paused","dataCreditsUsed":0,"actionCreditsUsed":0}'; fi;;
`);
  const o = { factory: t.f, client, play, stage: "build" as const, mode: "live" as const };
  const nodeTest = () => clayx(["workflows", "nodes", "test", "wf_mine", "nd_1", "--inputs", "{}"], o);
  expect(nodeTest().exitCode).toBe(0);
  expect(loadPlay(t.f, play).spend.buildTestPending).toBeUndefined();
  expect(nodeTest().exitCode).toBe(0);
  expect(nodeTest().exitCode).toBe(0);
});

test("every Build attempt starts without the last attempt's node-test marker (GREE-16 #18)", async () => {
  t = tempFactory();
  const scripted = new ScriptedRunner("lookalikes");
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-01" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "no holdouts in the fixture" });
  const stale = { workflowId: "wf_old", runId: "wfr_old" };
  savePlay(t.f, { ...loadPlay(t.f, ref), spend: { ...loadPlay(t.f, ref).spend, buildTestPending: stale } });
  let seen: unknown = "never ran";
  await advance(t.f, ref, { runner: { name: "probe", runStage: async (ctx) => {
    if (ctx.stage === "build") seen = loadPlay(t.f, ref).spend.buildTestPending;
    return scripted.runStage(ctx);
  } }, maxSteps: 1 });
  expect(seen).toBeUndefined();
  // A whole play from idea to Build: ~2s locally, over 5s on CI runners (like the other full-pipeline tests).
}, 30_000);

test("Gate A puts the plan estimate next to the cap and flags estimate × minRealRowsPerAssertion above it (GREE-13 #9)", () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "Budget probe");
  const plan = (estimate: string) => writeFileSync(join(playDir(t.f, play), "plan.md"), `# Plan\n## Cost estimate\n${estimate}\n\nassumptions\n## Risks\n`);
  t.f.config.maxCreditsPerPlay = 500;
  t.f.config.minRealRowsPerAssertion = 3;
  plan("Estimate: 320 credits/run; 1300 credits/month");
  const warning = gateCreditWarning(t.f, play, "A");
  expect(warning).toContain("320 credits/run");
  expect(warning).toContain("960");
  expect(warning).toContain("hard ceiling of 500");
  const credits = showJson(t.f, loadPlay(t.f, play)).credits;
  expect(credits).toMatchObject({ planned: 320, cap: 500, spent: 0 });
  plan("Estimate: 160 credits/run; 640 credits/month");
  expect(gateCreditWarning(t.f, play, "A")).toBeNull();
  plan("Estimate: unknown");
  expect(gateCreditWarning(t.f, play, "A")).toContain("no complete plan credit estimate");
  savePlay(t.f, { ...loadPlay(t.f, play), deliverable: "segment" });
  expect(gateCreditWarning(t.f, play, "A")).toBeNull();
});

test("the default scripted play (the one gw demo runs) reaches Gate A under the default ceiling: its estimate is per input record (ORCHID-242)", async () => {
  t = tempFactory({ gold: true });
  const play = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "unit" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, play, { runner });
  acceptAllDefaults(t.f, play);
  await advance(t.f, play, { runner });
  expect(loadPlay(t.f, play).stage).toBe("gate_a");
  t.f.config.maxCreditsPerPlay = 500;
  t.f.config.minRealRowsPerAssertion = 3;
  // 40 credits for one seed × 3 real rows = 120, inside 500. A batch figure (8 seeds, 320/run) would have warned.
  expect(showJson(t.f, loadPlay(t.f, play)).credits).toMatchObject({ planned: 40 });
  expect(gateCreditWarning(t.f, play, "A")).toBeNull();
}, 30_000);
