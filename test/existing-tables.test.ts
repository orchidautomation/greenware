import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, EXIT_DENIED } from "../src/clay/clayx.ts";
import { clientDir, loadClient, PACKAGE_ROOT } from "../src/core/factory.ts";
import { previewCuts } from "../src/core/cuts.ts";
import { applyAutoApprove, isGateApproved, loadApproval, reviewGate } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { nextStep } from "../src/core/next.ts";
import { ledgerPath } from "../src/core/ledger.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { exportResults } from "../src/core/results.ts";
import { Prereqs } from "../src/core/schemas.ts";
import { validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { cutShort, decideRead as decideGate, fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

const table = "t_demo123";
const source = `source:${table}`, destination = `destination:${table}`;
let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_CLAY_BIN;
  delete process.env.GW_SCENARIO;
});

const fixturePrereqs = JSON.parse(readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "prereqs.json"), "utf8"));

function atGate(uses: string[]) {
  t = tempFactory({ gold: true });
  process.env.GW_SCENARIO = "table-handoff";
  const ref = createPlay(t.f, "acme", "Existing table handoff", { id: "table-play" });
  const dir = playDir(t.f, ref);
  for (const stage of ["decompose", "spec", "plan"]) cpSync(join(SCRIPTED_DIR, "lookalikes", stage), dir, { recursive: true });
  const contract = join(dir, "contract.json");
  writeFileSync(contract, readFileSync(contract, "utf8").replace("acme/lookalikes-01", "acme/table-play"));
  const pre = join(dir, "prereqs.json");
  writeFileSync(pre, JSON.stringify({ triggers: fixturePrereqs.triggers, existingTables: uses, risks: [] }));
  writeFileSync(join(dir, "plan.md"), readFileSync(join(dir, "plan.md"), "utf8").replace(/^\| output \|.*\n/m, ""));
  savePlay(t.f, { ...ref, stage: "gate_a", status: "gate" });
  const approve = (...allowTables: string[]) => decideGate(t.f, ref, { gate: "A", decision: "approved", allowTables });
  const call = (args: string[], stage: "build" | "verify" | "research" | "publish" = "build") =>
    clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), play: ref, stage, mode: t.f.config.clay });
  return { ref, dir, pre, approve, call };
}

test("Decompose and Plan accept named manual imports and single-table sources, not anonymous writes or missing directions", () => {
  const { dir, pre, approve } = atGate([source, destination]);
  const bd = join(dir, "breakdown.json");
  const breakdown = JSON.parse(readFileSync(bd, "utf8"));
  writeFileSync(bd, JSON.stringify({ ...breakdown, destinations: [`Append rows to Clay table ${table}`] }));
  expect(validateStage("decompose", dir, t.f.config).join()).toContain("manual import");
  writeFileSync(bd, JSON.stringify({ ...breakdown, destinations: [`Existing Clay table ${table} (manual import)`] }));
  expect(validateStage("decompose", dir, t.f.config)).toEqual([]);
  writeFileSync(pre, JSON.stringify({ ...fixturePrereqs, existingTables: [source, destination] }));
  const plan = join(dir, "plan.md");
  writeFileSync(plan, readFileSync(plan, "utf8").replace(/^\| source .*$/m, `| source | Accounts CSV | audience.source.accounts-csv | table: ${table} | 10 | no candidate fits: the accounts arrive in a table |`));
  expect(validateStage("plan", dir, t.f.config)).toEqual([]);
  writeFileSync(pre, JSON.stringify({ ...fixturePrereqs, existingTables: [] }));
  expect(validateStage("plan", dir, t.f.config).join()).toContain("destination:t_ID");
  expect(validateStage("plan", dir, t.f.config).join()).toContain("source:t_ID");
  expect(() => approve()).toThrow(/destination:t_ID/);
  const ledger = join(clientDir(t.f, "acme"), "ledger.jsonl");
  expect(existsSync(ledger) ? readFileSync(ledger, "utf8") : "").not.toContain('"create"');
  for (const invalid of [["source:*"], ["create:t_demo123"], ["source:foo"], [source, source]]) {
    expect(Prereqs.safeParse({ existingTables: invalid }).success).toBe(false);
  }
});

test("Gate A requires exactly the declared uses, not a normal approval, standing replan ruling or missing table", () => {
  const { ref, dir, pre, approve, call } = atGate([source, destination]);
  expect(call(["tables", "rows", "list", table]).exitCode).toBe(EXIT_DENIED);
  for (const args of [[], [source], [source, source], [source, destination, "source:t_other"]]) expect(() => approve(...args)).toThrow(/--allow-table/);
  expect(existsSync(join(dir, "setup.json"))).toBe(false);
  savePlay(t.f, { ...loadPlay(t.f, ref), autoApprove: { gate: "A", by: "reviewer", at: "now", comment: "go" } });
  expect(applyAutoApprove(t.f, ref)).toBe(false);
  expect(loadPlay(t.f, ref).stage).toBe("gate_a");
  writeFileSync(pre, JSON.stringify({ ...fixturePrereqs, existingTables: ["source:t_unknown"] }));
  reviewGate(t.f, ref, "A");
  expect(() => approve("source:t_unknown")).toThrow(/could not confirm existing table/);
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  writeFileSync(pre, JSON.stringify({ ...fixturePrereqs, existingTables: [source, destination] }));
  reviewGate(t.f, ref, "A");
  const r = Bun.spawnSync([process.execPath, join(PACKAGE_ROOT, "src", "cli", "main.ts"), "approve", "acme/table-play", "--gate", "A", "--allow-table", source, "--allow-table", destination, "--no-run"], {
    env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" },
  });
  expect(r.exitCode).toBe(0);
  expect(loadApproval(t.f, ref, "A")?.tableConsent).toEqual({ play: "acme/table-play", workspaceId: "ws_demo", mode: "twin", uses: [source, destination] });
});

test("only the approved source and running Build/Verify may read; scoped consent grants no table changes or joins", () => {
  const { ref, dir, approve, call } = atGate([source]);
  approve(source);
  const rows = ["tables", "rows", "list", table];
  expect(call(rows).exitCode).toBe(EXIT_DENIED);
  savePlay(t.f, { ...loadPlay(t.f, ref), status: "running" });
  expect(call(rows).json).toMatchObject({ data: [{ id: "r_demo123" }] });
  expect(call(rows, "verify").exitCode).toBe(EXIT_DENIED);
  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "verify" });
  expect(call(rows, "verify").exitCode).toBe(0);
  for (const args of [["tables", "rows", "get", "t_other", "r_1"], ["tables", "query-live", "t_other", "--query", "SELECT COUNT(*)"], ["tables", "query", "--query", "joins.json"], ["tables", "update", table, "--query-enabled", "true"], ["tables", "create", "--name", "new"]]) {
    expect(call(args, "verify").exitCode).toBe(EXIT_DENIED);
  }
  expect(call(["tables", "update", table, "--query-enabled", "true"], "publish").exitCode).toBe(EXIT_DENIED);
  expect(call(rows, "research").exitCode).toBe(EXIT_DENIED);
  appendFileSync(join(dir, "plan.md"), "\nchanged");
  expect(call(rows, "verify").exitCode).toBe(EXIT_DENIED);
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
});

test("an Audiences-enabled play exports only the approved destination node's flat columns; no automatic import", () => {
  const { ref, dir, approve, call } = atGate([destination]);
  t.f.config.clay = "live";
  const csv = 'run_id,n_output,inputs\nr1,"{""company"":""Acme, Inc."",""count"":2,""note"":""=1+1""}",private\n';
  const raw = join(t.f.root, "test-export.csv");
  writeFileSync(raw, csv);
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
    "tables get") echo '{"id":"t_demo123","type":"regular","workspace":{"id":"ws_demo"}}';;
    "workflows nodes") echo '{"node":{"id":"n_output","name":"[GREENWARE] result t_demo123","nodeType":"code"}}';;
    "workflows runs") if [ "$3" = list ]; then echo '{"data":[{"runId":"wfr_1","status":"completed","createdAt":"2026-12-08T09:00:00.000Z"},{"runId":"wfr_0","status":"completed","createdAt":"2026-11-08T09:00:00.000Z"}],"workspace":{"id":"ws_demo"}}'; exit 0; fi; cp "${raw}" "\${!#}"; echo '{"status":"finished","workspace":{"id":"ws_demo"}}';;
  `);
  approve(destination);
  savePlay(t.f, { ...loadPlay(t.f, ref), status: "running" });
  expect(call(["tables", "rows", "list", table]).exitCode).toBe(EXIT_DENIED);
  const build = { workflowId: "wf_output", workflowName: "Handoff", triggerIds: ["trg_1"], nodes: [{ id: "n_output", name: "[GREENWARE] result", nodeType: "code" }] };
  writeFileSync(join(dir, "build.json"), JSON.stringify(build));
  expect(validateStage("build", dir, t.f.config).join()).toContain("[GREENWARE] result t_demo123");
  build.nodes[0]!.name += ` ${table}`;
  writeFileSync(join(dir, "build.json"), JSON.stringify(build));
  writeFileSync(join(dir, "build.md"), "## Built\nx\n\n## Deviations from plan\nnone\n\n## Open issues\nnone\n");
  expect(validateStage("build", dir, t.f.config)).toEqual([]);
  writeFileSync(join(dir, "snapshot.json"), JSON.stringify(signRecord(t.f.root, { workflowId: build.workflowId, snapshotId: "snap_1", takenAt: "now", estimatedCredits: null })));
  expect(() => exportResults(t.f, ref, { table: "t_wrong" })).toThrow(/not a Gate A-approved destination/);
  // A table is the client's, so only live runs reach its file: none before the play is published.
  expect(() => exportResults(t.f, ref, { table })).toThrow(/isn't published, so it has no live runs/);
  expect(() => exportResults(t.f, ref, { table, testRuns: true })).toThrow(/live runs only/);
  writeFileSync(join(dir, "published.json"), JSON.stringify({ workflowId: "wf_output", publishedAt: "2026-12-01T00:00:00.000Z" }));
  // A run that may be a test stops a table's file too.
  expect(() => exportResults(t.f, ref, { table })).toThrow(/has no record of the publish.*No CSV was written for the table/);
  appendFileSync(ledgerPath(t.f, "acme"), `${JSON.stringify({ ts: "2026-12-01T00:00:00.000Z", play: "acme/table-play", stage: "publish", mode: "live", args: ["workflows", "publish", "wf_output"], class: "gated", exitCode: 0, denied: null })}\n`);
  const out = exportResults(t.f, ref, { table });
  expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8")).toMatch(/export start wf_output --node n_output --run-id wfr_1 --wait/);
  expect(out.path).toBe(join(dir, "deliverables", `${table}.csv`));
  expect(readFileSync(out.path, "utf8")).toBe('"company","count","note"\r\n"Acme, Inc.","2","=1+1"\r\n'); // for Clay to import, so nothing is added to a value
  expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").split("\n").filter((s) => s.startsWith("tables"))).toEqual([`tables get ${table}`]);
  appendFileSync(join(dir, "prereqs.json"), " ");
  expect(() => exportResults(t.f, ref, { table })).toThrow(/not a Gate A-approved destination/);
});

test("Gate A's next.command never pre-fills --allow-table; the reason names each use for the person to approve (GREE-17 #13)", () => {
  const { ref } = atGate([source, destination]);
  const next = nextStep(t.f, loadPlay(t.f, ref));
  expect(next.command).not.toContain(`--allow-table ${source}`);
  expect(next.command).not.toContain(`--allow-table ${destination}`);
  expect(next.command).not.toContain(table);
  expect(next.command?.match(/--allow-table "<use \d, only if the user approved it>"/g)).toHaveLength(2);
  expect(next.reason).toContain(`${source} (reads its rows)`);
  expect(next.reason).toContain(`${destination} (a CSV they import by hand)`);
  expect(next.review).toContain("prereqs.json");
  // Run as written, the placeholder is refused instead of approving the planner's own list.
  const r = Bun.spawnSync([process.execPath, join(PACKAGE_ROOT, "src", "cli", "main.ts"), "approve", "acme/table-play", "--gate", "A", "--allow-table", "<use 1, only if the user approved it>", "--no-run"], {
    env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" },
  });
  expect(r.exitCode).not.toBe(0);
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
});

test("an approval with --allow-table that gw was killed in is finished with it", async () => {
  const { ref, approve } = atGate([source, destination]);
  previewCuts(t.f, ref); // as when the play reaches the gate
  const { play, given, resumed } = await cutShort(t.f, ref, () => approve(source, destination));
  expect([...(given.tableConsent?.uses ?? [])].sort()).toEqual([source, destination].sort());
  expect(resumed).toEqual(given);
  expect(play).toMatchObject({ stage: "build", status: "ready" });
});
