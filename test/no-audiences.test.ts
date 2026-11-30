import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { exportResults } from "../src/core/results.ts";
import { readSuppressionCsv, saveSuppressionList } from "../src/core/suppression.ts";
import { validateStage } from "../src/core/validate.ts";
import { refreshWorkspace } from "../src/core/workspace.ts";
import { ScriptedRunner, SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_SCENARIO;
  delete process.env.GW_CLAY_BIN;
});

/** A play folder whose context snapshot says the client's plan has (or hasn't) Audiences. */
function playFolder(audiencesAvailable: boolean, lists: string[] = []) {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  const client = join(dir, ".greenware", "context", "client");
  mkdirSync(join(client, "suppression"), { recursive: true });
  writeFileSync(join(client, "workspace.json"), JSON.stringify({ audiences: audiencesAvailable ? { companies: [{ id: "audseg_real1" }] } : {}, audiencesAvailable }));
  for (const l of lists) writeFileSync(join(client, "suppression", `${l}.csv`), "domain\nacme.com\n");
  return dir;
}

function decompose(dir: string, destinations: string[]) {
  const fx = join(SCRIPTED_DIR, "lookalikes", "decompose");
  writeFileSync(join(dir, "breakdown.md"), readFileSync(join(fx, "breakdown.md"), "utf8"));
  writeFileSync(join(dir, "breakdown.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(fx, "breakdown.json"), "utf8")), destinations }));
  return validateStage("decompose", dir, t.f.config);
}

test("Decompose never routes results to a Clay table; without Audiences it names the run export, never 'unresolved'", () => {
  let dir = playFolder(true);
  expect(decompose(dir, ["Audiences: pending_ae_review"])).toEqual([]);
  expect(decompose(dir, ["Clay table [GREENWARE] accounts (workflows cannot write table rows, unresolved)"])[0]).toContain("tables are inventory only");
  dir = playFolder(false);
  expect(decompose(dir, ["Run export: deliverables/results.csv", "HubSpot: create task"])).toEqual([]);
  const errs = decompose(dir, ["Audiences: pending_ae_review", "accounts list (mechanism unresolved)"]);
  expect(errs).toContainEqual(expect.stringContaining("needs Audiences, which this client's Clay plan doesn't include"));
  expect(errs).toContainEqual(expect.stringContaining("is unresolved"));
  expect(errs).toContainEqual(expect.stringContaining('must include "Run export: deliverables/results.csv"'));
});

function plan(dir: string, rows: string, prereqs = '{"fields":[],"audiences":[],"records":[],"external":[]}') {
  const fx = readFileSync(join(SCRIPTED_DIR, "no-audiences", "plan", "plan.md"), "utf8");
  writeFileSync(join(dir, "plan.md"), fx.replace(/## Audiences[\s\S]*?(?=## Function reuse)/, `## Audiences\n| Role | Audience | Origin | Expected count |\n|---|---|---|---|\n${rows}\n\n`));
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n a --> b\n");
  writeFileSync(join(dir, "prereqs.json"), prereqs);
  return validateStage("plan", dir, t.f.config);
}

test("without Audiences the plan's data table needs a source, the run export and saved suppression lists, and no audiences anywhere", () => {
  const dir = playFolder(false, ["customers"]);
  const src = "| source | Closed-won CSV | csv: weekly upload | ~40 |";
  const out = "| output | [GREENWARE] result | export: deliverables/results.csv | ~25 per seed |";
  expect(plan(dir, [src, "| suppression | `suppression/customers` | list | 900 |", out].join("\n"))).toEqual([]);
  // A list the client hasn't saved is valid here: the engine waits for a person to save it (next test).
  expect(plan(dir, [src, "| suppression | `suppression/partners` | list | 10 |", out].join("\n"))).toEqual([]);
  expect(plan(dir, [src, "| suppression | partners | list | 10 |", out].join("\n"))[0]).toContain("must name its list as suppression/<name>");
  expect(plan(dir, [src].join("\n"))).toContainEqual(expect.stringContaining("needs an output row with origin export"));
  expect(plan(dir, ["| source | `audseg_real1` | existing | 40 |", out].join("\n"))[0]).toContain("must start with csv, webhook");
  expect(plan(dir, [src, "| staging | x | csv | 1 |", out].join("\n"))[0]).toContain('role "staging" needs Audiences');
  const withSegment = '{"fields":[],"audiences":[{"entityType":"companies","name":"[GREENWARE] x: y","description":"d","filter":{}}],"records":[],"external":[]}';
  expect(plan(dir, [src, out].join("\n"), withSegment)).toContainEqual(expect.stringContaining("prereqs.json: lists audiences"));
  // With Audiences, the same export-only table is still an audience plan and fails as one.
  const aud = playFolder(true);
  expect(plan(aud, [src, out].join("\n"))).toContainEqual(expect.stringContaining("must start with existing, new, net-new"));
});

test("a plan needing a suppression list nobody saved waits once for a person, then goes to Gate A without re-planning", async () => {
  t = tempFactory();
  process.env.GW_SCENARIO = "no-audiences";
  await refreshWorkspace(t.f, "acme");
  const runner = new ScriptedRunner("no-audiences");
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "needs-lists" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  let play = await advance(t.f, ref, { runner });
  expect(play.stage).toBe("plan");
  expect(play.status).toBe("waiting_human");
  expect(play.statusMessage).toContain("gw client suppression acme customers --csv <file>");
  const planRuns = () => loadPlay(t.f, ref).attempts.filter((a) => a.stage === "plan").length;
  expect(planRuns()).toBe(1); // no agent retry burned on something only a person can supply
  // Nothing moves until the list exists.
  expect((await advance(t.f, ref, { runner })).status).toBe("waiting_human");
  writeFileSync(join(t.f.root, "customers.csv"), "domain\nacme.com\n");
  saveSuppressionList(t.f, "acme", readSuppressionCsv("customers", join(t.f.root, "customers.csv")));
  const { releasePlaysWaitingOnLists } = await import("../src/core/engine.ts");
  const released = releasePlaysWaitingOnLists(t.f, "acme");
  expect(released.map((p) => [p.id, p.stage])).toEqual([["needs-lists", "gate_a"]]);
  play = loadPlay(t.f, ref);
  expect(play.stage).toBe("gate_a");
  expect(planRuns()).toBe(1);
}, 60_000);

test("without Audiences, Build must end the workflow in the [GREENWARE] result node the export reads", () => {
  const dir = playFolder(false);
  writeFileSync(join(dir, "build.md"), "# Build\n\n## Built\nx\n\n## Deviations from plan\nNone.\n\n## Open issues\nNone.\n");
  const build = (names: string[]) => {
    writeFileSync(join(dir, "build.json"), JSON.stringify({ workflowId: "wf_1", workflowName: "x", triggerIds: ["trg_1"], nodes: names.map((n, i) => ({ id: `n${i}`, name: n, nodeType: "code" })) }));
    return validateStage("build", dir, t.f.config);
  };
  expect(build(["Find similar", "[GREENWARE] result"])).toEqual([]);
  expect(build(["Find similar", "Write to Audiences: pending"])[0]).toContain('needs a code node named "[GREENWARE] result"');
});

test("a play on a twin workspace without Audiences runs idea → done: CSV source, factory suppression code node, run export", async () => {
  t = tempFactory();
  process.env.GW_SCENARIO = "no-audiences";
  // The workspace refresh records the plan's missing Audiences, as `gw client refresh` does.
  expect((await refreshWorkspace(t.f, "acme")).audiencesAvailable).toBe(false);
  writeFileSync(join(t.f.root, "customers.csv"), "domain\nacme.com\nnorthbeam.io\n");
  saveSuppressionList(t.f, "acme", readSuppressionCsv("customers", join(t.f.root, "customers.csv")));
  const runner = new ScriptedRunner("no-audiences");
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-csv" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  let play = await advance(t.f, ref, { runner });
  expect(play.stage).toBe("gate_a");
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" });
  play = await advance(t.f, ref, { runner });
  expect(play.stage).toBe("gate_b");
  decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts" });
  play = await advance(t.f, ref, { runner });
  expect(play.status).toBe("done");
  const dir = playDir(t.f, ref);
  const built = JSON.parse(readFileSync(join(dir, "build.json"), "utf8")) as { nodes: Array<{ name: string }> };
  expect(built.nodes.map((n) => n.name)).toEqual(expect.arrayContaining(["[GREENWARE] suppress: customers", "[GREENWARE] result"]));
  expect(readFileSync(join(dir, "deliverables", "README.md"), "utf8")).toContain("gw export");
  // No Audiences call was made by any stage after the refresh (the plan can't run them).
  const ledger = readFileSync(join(t.f.root, "clients", "acme", "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args?: string[]; play?: string | null });
  expect(ledger.filter((e) => e.play).length).toBeGreaterThan(10); // the stages did talk to Clay
  expect(ledger.filter((e) => e.play && e.args?.[0] === "audiences")).toEqual([]);
  expect(loadPlay(t.f, ref).status).toBe("done");
}, 60_000);

test("gw export writes the result node's runs to deliverables/results.csv through Clay's run export", async () => {
  t = tempFactory();
  t.f.config.clay = "live";
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  const dir = playDir(t.f, ref);
  writeFileSync(join(dir, "build.json"), JSON.stringify({ workflowId: "wf_9", workflowName: "x", triggerIds: ["trg_1"], nodes: [{ id: "nd_res", name: "[GREENWARE] result", nodeType: "code" }] }));
  // The fake Clay writes the CSV where --output says, like the real CLI with --wait.
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `  "workflows runs") out=""; prev=""; for a in "$@"; do [ "$prev" = "--output" ] && out="$a"; prev="$a"; done; printf 'run_id,nd_res\\nwr_1,"{""domain"":""acme.com""}"\\n' > "$out"; echo "{\\"workspace\\":{\\"id\\":\\"ws_demo\\"},\\"status\\":\\"completed\\",\\"file\\":\\"$out\\"}";;`);
  const r = exportResults(t.f, ref);
  expect(r.path).toBe(join(dir, "deliverables", "results.csv"));
  expect(readFileSync(r.path, "utf8")).toContain("wr_1");
  const call = readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").trim().split("\n").find((l) => l.startsWith("workflows runs export"))!;
  expect(call).toContain("start wf_9 --node nd_res --status completed");
  // A workflow that writes elsewhere has nothing to export.
  writeFileSync(join(dir, "build.json"), JSON.stringify({ workflowId: "wf_9", workflowName: "x", triggerIds: ["trg_1"], nodes: [{ id: "n1", name: "Write to Audiences", nodeType: "tool" }] }));
  expect(() => exportResults(t.f, ref)).toThrow('no "[GREENWARE] result" node');
  expect(existsSync(join(dir, "deliverables"))).toBe(true);
});
