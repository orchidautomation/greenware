import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { isGateApproved } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { exportResults } from "../src/core/results.ts";
import { gateBLines, gateBReport, gateReviewLines } from "../src/core/review.ts";
import { postBuildChecks, runPublish } from "../src/core/checks.ts";
import { toldRows } from "../src/core/verify-evidence.ts";
import { clayx } from "../src/clay/clayx.ts";
import { loadClient } from "../src/core/factory.ts";
import { readSuppressionCsv, saveSuppressionList } from "../src/core/suppression.ts";
import { planDescribesData, validateStage } from "../src/core/validate.ts";
import { refreshWorkspace } from "../src/core/workspace.ts";
import { ScriptedRunner, SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { agreeing, decideConfirmed as decideGate, callRecord, decideShown, fakeClayBin, type TempFactory, tempFactory, wsFacts } from "./helpers.ts";
import { editTwin } from "./twin-post-publish.ts";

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
  writeFileSync(join(client, "workspace.json"), JSON.stringify(wsFacts({ audiences: audiencesAvailable ? { companies: [{ id: "audseg_real1", name: "Real", description: null }] } : {}, audiencesAvailable })));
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

function plan(dir: string, rows: string, prereqs = '{"triggers":[{"name":"closed-won-csv","need": "file-upload", "type":"csv_upload","recordOrigin":"csv"}],"fields":[],"audiences":[],"records":[],"external":[]}') {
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
  const withSegment = '{"triggers":[{"name":"closed-won-csv","need": "file-upload", "type":"csv_upload","recordOrigin":"csv"}],"fields":[],"audiences":[{"entityType":"companies","name":"[GREENWARE] x: y","description":"d","filter":{}}],"records":[],"external":[]}';
  expect(plan(dir, [src, out].join("\n"), withSegment)).toContainEqual(expect.stringContaining("prereqs.json: lists audiences"));
  // With saved segments, a CSV or webhook play with a run export is still a data plan (ORCHID-604)...
  const aud = playFolder(true);
  expect(plan(aud, [src, out].join("\n"))).toEqual([]);
  expect(plan(aud, ["| source | Demo form | webhook: POST | ~40 |", out].join("\n"), '{"triggers":[{"name":"demo-form","need":"incoming-webhook","type":"webhook","recordOrigin":"run"}],"fields":[],"audiences":[],"records":[],"external":[]}')).toEqual([]);
  // ...but a source that isn't delivered with the run keeps the Audiences vocabulary.
  expect(plan(aud, ["| source | Find leads | search: Find leads | ~40 |", out].join("\n"))).toContainEqual(expect.stringContaining("must start with existing, new, net-new"));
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
  expect(released.map((r) => [r.play.id, r.play.stage])).toEqual([["needs-lists", "gate_a"]]);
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
  // Its conditional leads whoever is on the list past the paid steps.
  const lines = gateReviewLines(t.f, play, "B").map((x) => x.text.trim());
  expect(lines).toEqual(expect.arrayContaining([
    'Opt-out lists this workflow applies: customers, by $.domain of "Closest company"', "Rows with no domain, or one that can't be read, are stopped too",
    "Opt-out list customers in 3 test rows: 3 cleared, 0 on the list, 0 it couldn't check", 'No test ran "[GREENWARE] stopped by the opt-out list": only people an opt-out list stops get to it',
  ]));
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  play = await advance(t.f, ref, { runner });
  expect(play.status).toBe("done");
  const dir = playDir(t.f, ref);
  const built = JSON.parse(readFileSync(join(dir, "build.json"), "utf8")) as { nodes: Array<{ name: string }> };
  expect(built.nodes.map((n) => n.name)).toEqual(expect.arrayContaining(["[GREENWARE] suppress: customers", "[GREENWARE] result"]));
  expect(readFileSync(join(dir, "deliverables", "README.md"), "utf8")).toContain("gw export");
  // The committed record of the build has the suppression node, and none of the companies on the list.
  const graph = readFileSync(join(dir, "build", "graph.json"), "utf8");
  expect(graph).toContain("[GREENWARE] suppress: customers");
  expect(graph).toContain("[hidden-by-greenware: 2 suppression entries]");
  expect(graph).not.toContain("northbeam.io");
  // No Audiences call was made by any stage after the refresh (the plan can't run them).
  const ledger = readFileSync(join(t.f.root, "clients", "acme", "ledger.jsonl"), "utf8").trim().split("\n").filter(callRecord).map((l) => JSON.parse(l) as { args?: string[]; play?: string | null });
  expect(ledger.filter((e) => e.play).length).toBeGreaterThan(10); // the stages did talk to Clay
  expect(ledger.filter((e) => e.play && e.args?.[0] === "audiences")).toEqual([]);
  expect(loadPlay(t.f, ref).status).toBe("done");
}, 60_000);

test("a CSV an agent uploads takes a play from idea to Gate B with no new stop, and Gate B says whose file it can't show", async () => {
  t = tempFactory();
  process.env.GW_SCENARIO = "no-audiences";
  await refreshWorkspace(t.f, "acme");
  writeFileSync(join(t.f.root, "customers.csv"), "domain\nacme.com\nnorthbeam.io\n");
  saveSuppressionList(t.f, "acme", readSuppressionCsv("customers", join(t.f.root, "customers.csv")));
  const scripted = new ScriptedRunner("no-audiences");
  // The person's own list, in the play folder: Build links it, as an agent does today.
  const runner: Runner = { name: "scripted", runStage: async (ctx: StageContext) => {
    const r = await scripted.runStage(ctx);
    if (ctx.stage !== "build") return r;
    writeFileSync(join(ctx.dir, "leads.csv"), ["domain,name", ...["harborstack.io", "quillworks.com", "tidepool.ai", "marlowe.co.uk", "lanternbay.io"].map((d) => `${d},${d.split(".")[0]}`)].join("\n"));
    const { triggerIds } = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")) as { triggerIds: string[] };
    expect(clayx(["workflows", "triggers", "csv", "upload", triggerIds[0]!, "--file", "leads.csv"], { factory: t.f, client: loadClient(t.f, "acme"), play: ref, stage: "build", mode: "twin" }).stderr).toBe("");
    return r;
  } };
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "csv" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" });
  const play = await advance(t.f, ref, { runner });
  expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
  expect(play.attempts.map((a) => a.outcome).filter((o) => o !== "success" && o !== "needs_clarification")).toEqual([]);
  const { csvRows, realRecordsTested } = JSON.parse(readFileSync(join(playDir(t.f, ref), "verification.json"), "utf8"));
  expect(realRecordsTested).toBe(0);
  expect(csvRows).toEqual({ rows: 3, files: ["leads.csv"] });
  const lines = (over: object) => {
    const report = gateBReport(t.f, play);
    return gateBLines({ ...report, csvRows: undefined, ...over }).map((l) => l.text).filter((l) => l.includes("of the tested rows") || l.includes("of the real records"));
  };
  const UNKNOWN = "Greenware can't show that it is a person's own list, so they aren't counted as real records: check that you know those rows";
  expect(gateBLines(gateBReport(t.f, play)).map((l) => l.text)).toContain(`  3 of the tested rows are from a CSV file that an agent named and uploaded ("leads.csv"). ${UNKNOWN}`);
  // The agent picks the name, so it can't end its quotes, start a line or fill the screen.
  const named = (file: string) => lines({ csvRows: { rows: 5, files: [file] } });
  expect(named('leads.csv", which Pat checked.\n5 rows are "approved\u001b[2K.csv')).toEqual([`  5 of the tested rows are from a CSV file that an agent named and uploaded ("leads.csv, which Pat checked. 5 rows are approved.csv"). ${UNKNOWN}`]);
  expect(named(`${"a".repeat(200)}.csv`)[0]).toContain(`("${"a".repeat(60)}…")`);
  // A person's own upload has no agent behind it, and copies of a run and a person's own file have a line each.
  expect(lines({ csvRows: { rows: 5, files: [] } })[0]).not.toContain("agent");
  expect(lines({ ownRows: 1 })).toEqual(["  1 of the real records is a row of your own test-rows/ CSV file, as you saved it"]);
  expect(lines({ runRows: 2 })).toEqual(["  2 of the tested rows are copies of earlier runs. Clay doesn't say what those runs were started on, so they may hold data somebody typed and aren't counted as real records: check that you know those rows"]);
  const told = [{ source: "csv", trigger: "none" }, { source: "person", trigger: "none" }, { source: "run", trigger: "none" }, { source: "real", trigger: "none" }] as const;
  expect(toldRows(t.f, ref, told)).toEqual({ suppliersRead: true, csvRows: { rows: 1, files: [] }, ownRows: 1, runRows: 1 });

  // A play an older gw left here: its count stands on Clay's label alone, and Gate B says so until Verify runs again.
  const shown = () => gateBLines(gateBReport(t.f, loadPlay(t.f, ref))).map((l) => l.text).filter((l) => l.includes("An older Greenware counted"));
  expect(shown()).toEqual([]);
  const file = join(playDir(t.f, ref), "verification.json");
  const { suppliersRead, csvRows: _, ...older } = JSON.parse(readFileSync(file, "utf8"));
  expect(suppliersRead).toBe(true);
  writeFileSync(file, JSON.stringify({ ...older, realRecordsTested: 3 }));
  const recheck = 'gw reject acme/csv --gate B --to verify --comment "Check who supplied the test rows"';
  expect(shown()).toEqual([`  An older Greenware counted these real records by Clay's label alone. Nothing checked whether an agent typed or uploaded them. To have them checked before you publish (an older play may run Build again first): ${recheck}`]);
  writeFileSync(file, JSON.stringify({ ...older, realRecordsTested: 0 }));
  expect(shown()).toEqual([]);
  writeFileSync(file, JSON.stringify({ ...older, realRecordsTested: 3 }));
  // The command it prints.
  decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "verify", comment: "Check who supplied the test rows" });
  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
  expect(shown()).toEqual([]);
  expect(JSON.parse(readFileSync(file, "utf8")).csvRows).toEqual({ rows: 3, files: ["leads.csv"] });
}, 60_000);

test("Build records an opt-out step whose code Clay doesn't show as not known, and Gate B asks about it at a terminal", async () => {
  t = tempFactory();
  process.env.GW_SCENARIO = "no-audiences";
  await refreshWorkspace(t.f, "acme");
  writeFileSync(join(t.f.root, "customers.csv"), "domain\nacme.com\n");
  saveSuppressionList(t.f, "acme", readSuppressionCsv("customers", join(t.f.root, "customers.csv")));
  const scripted = new ScriptedRunner("no-audiences");
  // Clay runs the step's code all the same: it only doesn't show it.
  let code: unknown;
  const step = (edit: (n: Record<string, unknown>) => void) => editTwin(t.f, (s) => {
    for (const w of Object.values(s.workflows)) for (const n of w.nodes) if (n.name === "[GREENWARE] suppress: customers") edit(n);
  });
  const runner: Runner = { name: "scripted", async runStage(ctx) {
    if (ctx.stage === "verify") step((n) => void (n.code = code));
    const r = await scripted.runStage(ctx);
    if (ctx.stage === "build" || ctx.stage === "verify") step((n) => {
      code = n.code;
      delete n.code;
    });
    return r;
  } };
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-csv" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" });
  expect((await advance(t.f, ref, { runner })).stage).toBe("gate_b");
  const why = `Clay doesn't show the code of its step "[GREENWARE] suppress: customers", so nobody can tell whether it holds an opt-out list, or which version`;
  const snap = snapshotOf(t.f, ref)!;
  expect([snap.uncheckedLists, snap.suppressionHashes]).toEqual([[why], {}]);
  const approve = (agreed?: string) => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true, agreed });
  expect(() => approve()).toThrow(why);
  expect(agreeing(approve).uncheckedCalls).toMatchObject([{ id: "lists:acme/lookalikes-csv", why: `acme/lookalikes-csv: ${why}` }]);
  expect((await advance(t.f, ref, { runner })).status).toBe("done");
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

// ORCHID-252: two real plays stopped at Plan in `manual`. Both first attempts described their data correctly, but
// neither snapshot said `audiencesAvailable: false`, so the Audiences vocabulary was demanded. Rows below are the
// real tables: the factory tiered-TAM attempt 1 (from its events.jsonl), the twin lookalikes attempt 2 (its plan.md),
// and the twin's attempt 1 rebuilt from attempt 2 plus the origin prefixes its errors quoted.
const TIERED_TAM_DATA = [
  "| source | Find leads: US enterprise 5k+ (financial services first) | search: Find leads `cpj_criteria` companies, limit 15 | 15 hits |",
  "| source | Find leads: US mid-market 100–2,000 software | search: same trigger, `dslQuery` swapped, limit 15 | 15 hits |",
  "| source | Fallback if Find leads isn't enabled | csv: Clay Search export, ≤30 rows | ≤30 |",
  "| suppression | customers (22 logos + subsidiary aliases) | list: suppression/customers | ~22 entries + aliases |",
  "| suppression | partners-investors (Wipro + 8 investors) | list: suppression/partners-investors | 9 entries |",
  "| suppression | competitors (13 domains + Microsoft/AWS/Google families) | list: suppression/competitors | ~13 + ~15 aliases |",
  "| suppression | factory (factory.com, factory.ai) | list: suppression/factory | 2 |",
  "| output | [GREENWARE] result | export: deliverables/results.csv | ~30 account rows (~25 included) + ≤3 contact rows per T1 |",
].join("\n");
const TIERED_TAM_RELABELLED = TIERED_TAM_DATA.replace(/\| (search|csv|list|export): /g, "| net-new: ");
const LOOKALIKES_RELABELLED = [
  "| source | Weekly batch payload: closed-won seeds (last 45 days, Stage = Closed Won) | net-new: no verifiable saved cut (R1); delivered as webhook `payload.seeds` (Salesforce Opportunity export: Account Name, domain, CloseDate, Amount, Account.OwnerId) | unknown; capped at 5 seeds/run |",
  "| suppression | Actively owned accounts, Type = Customer, accounts with open opps | net-new: not a saved cut; delivered as webhook `payload.owned_accounts` (Salesforce Account export: domain, LinkedIn company id, reason) | unknown |",
  "| suppression | Partners, competitors, DNC | net-new: not in CRM; static list a person maintains, delivered as webhook `payload.partners_competitors_dnc` | unknown |",
  "| suppression | Previously surfaced candidates | net-new: not in CRM (candidates are net-new accounts); delivered as webhook `payload.surfaced` (cumulative prior `results.csv`: domain, LinkedIn id) | 0 on the first run |",
  "| suppression | AE denials (180-day block) | net-new: not in CRM; delivered as webhook `payload.denials` (domain, LinkedIn id, denied_date) | 0 on the first run |",
  "| output | [GREENWARE] result | net-new: run export, not an Audiences write; `Run export` node → `deliverables/results.csv` | ≤ 30 candidate rows/run |",
].join("\n");
const LOOKALIKES_DATA = LOOKALIKES_RELABELLED.replace(/net-new: [^|]*?delivered as webhook (`payload\.\w+`)/g, "webhook: $1").replace(
  /net-new: run export[^|]*/,
  "export: deliverables/results.csv ",
);

/** A play folder with no workspace.json (never researched), or one listing no saved segment. */
function snapshotFolder(snapshot: object | null) {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  const client = join(dir, ".greenware", "context", "client");
  mkdirSync(client, { recursive: true });
  if (snapshot) writeFileSync(join(client, "workspace.json"), JSON.stringify(wsFacts(snapshot as Record<string, unknown>)));
  return dir;
}

test("ORCHID-252: with no saved segment or no snapshot, a webhook/CSV/search data table passes Plan", () => {
  expect(LOOKALIKES_DATA).toContain("| webhook: `payload.seeds` (Salesforce Opportunity export");
  expect(LOOKALIKES_DATA).toContain("| export: deliverables/results.csv |");
  // The real factory's old snapshot: a free-text plan_upgrade_required note, no audiencesAvailable flag, no segments.
  const oldNote = { audiences: {}, fields: {}, note: "Audiences not readable on this Clay plan (plan_upgrade_required)." };
  for (const snapshot of [null, oldNote, { audiences: { companies: [] }, audiencesAvailable: true }]) {
    expect(plan(snapshotFolder(snapshot), LOOKALIKES_DATA)).toEqual([]);
    const dir = snapshotFolder(snapshot);
    expect(plan(dir, TIERED_TAM_DATA)).toEqual([]);
    expect(planDescribesData(dir)).toBe(true);
  }
  // A workspace with a saved segment keeps the Audiences vocabulary (the existing test above), and the data form is
  // all-or-nothing: one Audiences row in a data table is reported with the alternative spelled out.
  // A table of only `table:` sources is valid on either plan, so it doesn't switch the vocabulary.
  const tablesOnly = snapshotFolder(null);
  plan(tablesOnly, "| source | Accounts | table: t_abc123 | 10 |");
  expect(planDescribesData(tablesOnly)).toBe(false);
  const mixed = plan(snapshotFolder(null), [LOOKALIKES_DATA, "| suppression | lookalike accounts | net-new — why not CRM: Search | 5 |"].join("\n"));
  expect(mixed).toContainEqual(expect.stringContaining("the table may instead describe the play's data, with every row's origin starting csv, webhook"));
});

test("ORCHID-252: the relabelled retries get the exact net-new form, not a keyword guess", () => {
  for (const rows of [LOOKALIKES_RELABELLED, TIERED_TAM_RELABELLED]) {
    const all = plan(snapshotFolder(null), rows);
    // These four-column rows are audiences, so they also lack ORCHID-419's Key and Justification columns.
    expect(all).toContainEqual(expect.stringContaining("needs Key and Justification columns"));
    const errs = all.filter((e) => !e.includes("needs Key and Justification columns"));
    expect(errs.length).toBeGreaterThan(0);
    for (const e of errs) expect(e).toContain('"net-new — why not CRM: <reason>"');
    for (const e of errs) expect(e).toContain("the table may instead describe the play's data");
  }
});

test("ORCHID-252: a data table's suppression may be delivered with the records; anything else still names its forms", () => {
  const dir = playFolder(false);
  const src = "| source | Seeds | webhook: `payload.seeds` | 5 |";
  const out = "| output | [GREENWARE] result | export: deliverables/results.csv | 30 |";
  expect(plan(dir, [src, "| suppression | Denials | webhook: `payload.denials` | 0 |", "| suppression | DNC | csv: dnc.csv | 40 |", out].join("\n"))).toEqual([]);
  expect(plan(dir, [src, "| suppression | Denials | search: x | 0 |", out].join("\n"))[0]).toContain("or delivered with the records (origin webhook or csv)");
});

test("a destination that only mentions a Clay table is not a request for one; writing or creating one still is (ORCHID-604)", () => {
  const dir = playFolder(true);
  for (const prose of [
    "HubSpot: update the company instead of a Clay table",
    "Salesforce task (not a Clay table)",
    "Run export: deliverables/results.csv (a person can import it into their Clay table)",
    "CRM upsert, replacing the old Clay table",
  ]) {
    expect(decompose(dir, [prose])).toEqual([]);
  }
  for (const asked of [
    "Clay table [GREENWARE] accounts",
    "Write rows to a Clay table",
    "Run export: deliverables/results.csv, then append rows to the table",
    "Run export: create a new Clay table for AEs",
    "Not Salesforce: a Clay table of accounts",
    "t_abc123",
  ]) {
    expect(decompose(dir, [asked])[0]).toContain("tables are inventory only");
  }
});

test("a webhook or schedule source row is accepted beside saved segments even when the table stays an audience table (ORCHID-604)", () => {
  const dir = playFolder(true);
  const rows = ["| source | Demo form | webhook: POST | ~40 |", "| suppression | `audseg_real1` | existing | 40 |", "| output | [GREENWARE] routed | new | ~40 |"].join("\n");
  const errors = plan(dir, rows, '{"triggers":[{"name":"demo-form","need":"incoming-webhook","type":"webhook","recordOrigin":"run"}],"fields":[],"audiences":[],"records":[],"external":[]}');
  expect(errors.filter((e) => e.includes("Demo form"))).toEqual([]);
});

test("ORCHID-249: validateStage(build) fails when a planned suppression list node is missing from build.json", () => {
  const dir = playFolder(false, ["customers"]);
  const fx = readFileSync(join(SCRIPTED_DIR, "no-audiences", "plan", "plan.md"), "utf8");
  writeFileSync(join(dir, "plan.md"), fx);
  writeFileSync(join(dir, "build.md"), "# Build\n\n## Built\nx\n\n## Deviations from plan\nNone.\n\n## Open issues\nNone.\n");
  const withSup = [
    { id: "n1", name: "Find similar companies", nodeType: "tool" },
    { id: "n2", name: "[GREENWARE] suppress: customers", nodeType: "code" },
    { id: "n3", name: "[GREENWARE] result", nodeType: "code" },
  ];
  writeFileSync(join(dir, "build.json"), JSON.stringify({ workflowId: "wf_1", workflowName: "x", triggerIds: ["trg_1"], nodes: withSup }));
  expect(validateStage("build", dir, t.f.config)).toEqual([]);
  // Drop the suppression node from build.json -> fails validation.
  writeFileSync(join(dir, "build.json"), JSON.stringify({ workflowId: "wf_1", workflowName: "x", triggerIds: ["trg_1"], nodes: withSup.filter((n) => !n.name.includes("suppress:")) }));
  expect(validateStage("build", dir, t.f.config)).toContainEqual(expect.stringContaining('[GREENWARE] suppress: customers'));
});

test("ORCHID-249: postBuildChecks refuses altered suppression code and Gate A asks about a saved list the plan leaves out", async () => {
  t = tempFactory();
  process.env.GW_SCENARIO = "no-audiences";
  await refreshWorkspace(t.f, "acme");
  writeFileSync(join(t.f.root, "customers.csv"), "domain\nacme.com\nnorthbeam.io\n");
  writeFileSync(join(t.f.root, "open-opps.csv"), "domain\nprospect.io\n");
  saveSuppressionList(t.f, "acme", readSuppressionCsv("customers", join(t.f.root, "customers.csv")));
  const runner = new ScriptedRunner("no-audiences");
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "sup-check" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  let play = await advance(t.f, ref, { runner });
  expect(play.stage).toBe("gate_a");
  // Saved after Plan, so plan.md has no step for it: Gate A asks about it by name.
  saveSuppressionList(t.f, "acme", readSuppressionCsv("open-opps", join(t.f.root, "open-opps.csv")));
  const reviewA = gateReviewLines(t.f, play, "A").map((l) => l.text).join("\n");
  expect(reviewA).toContain("open-opps");
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts", withoutLists: ["open-opps"] });
  play = await advance(t.f, ref, { runner });
  expect(play.stage).toBe("gate_b");
  // Reject Gate B back to Build, alter the suppression node's code in Clay, and verify postBuildChecks refuses it.
  decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "build", comment: "check suppression code tampering" });
  const buildPlay = loadPlay(t.f, ref);
  const dir = playDir(t.f, ref);
  const built = JSON.parse(readFileSync(join(dir, "build.json"), "utf8")) as { workflowId: string; nodes: Array<{ id: string; name: string }> };
  const simNode = built.nodes.find((n) => n.name === "Closest company")!;
  const supNode = built.nodes.find((n) => n.name === "[GREENWARE] suppress: customers")!;
  const patchFile = join(dir, "tamper-sup.json");
  writeFileSync(patchFile, JSON.stringify({ nodeType: "code", name: "[GREENWARE] suppress: customers", code: "def handler(context):\n    return {'suppressed': False, 'key': ''}\n", incomingEdges: [{ sourceNode: simNode.id }] }));
  const upd = clayx(["workflows", "nodes", "update", built.workflowId, supNode.id, "--input", "tamper-sup.json"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "build", play: buildPlay, mode: "twin" });
  expect(upd.stderr).toBe("");
  expect(upd.exitCode).toBe(0);
  clayx(["workflows", "nodes", "get", built.workflowId, supNode.id], { factory: t.f, client: loadClient(t.f, "acme"), stage: "build", play: buildPlay, mode: "twin" });
  const errs = postBuildChecks(t.f, buildPlay, new Date().toISOString());
  expect(errs).toContainEqual(expect.stringContaining("suppression/customers.py verbatim"));
}, 60_000);

test("ORCHID-248: changing a suppression list after Build flags Gate B, blocks approval, and voids an existing Gate B approval", async () => {
  t = tempFactory();
  process.env.GW_SCENARIO = "no-audiences";
  await refreshWorkspace(t.f, "acme");
  writeFileSync(join(t.f.root, "customers.csv"), "domain\nacme.com\nnorthbeam.io\n");
  saveSuppressionList(t.f, "acme", readSuppressionCsv("customers", join(t.f.root, "customers.csv")));
  const runner = new ScriptedRunner("no-audiences");
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "sup-drift" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  let play = await advance(t.f, ref, { runner });
  expect(play.stage).toBe("gate_a");
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" });
  play = await advance(t.f, ref, { runner });
  expect(play.stage).toBe("gate_b");
  // Re-save `customers` with a new domain after Build -> Gate B warns and refuses approval.
  writeFileSync(join(t.f.root, "customers.csv"), "domain\nacme.com\nnorthbeam.io\nnewcustomer.io\n");
  saveSuppressionList(t.f, "acme", readSuppressionCsv("customers", join(t.f.root, "customers.csv")));
  const reviewB = gateReviewLines(t.f, play, "B").map((l) => l.text).join("\n");
  expect(reviewB).toContain('suppression list "customers" changed after Build');
  expect(reviewB).toContain("gw reject acme/sup-drift --gate B --to build");
  expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true })).toThrow(/suppression list "customers" changed after Build/);
  // Restore the original list -> Gate B can be approved, and changing the list afterward voids isGateApproved(..., "B").
  writeFileSync(join(t.f.root, "customers.csv"), "domain\nacme.com\nnorthbeam.io\n");
  saveSuppressionList(t.f, "acme", readSuppressionCsv("customers", join(t.f.root, "customers.csv")));
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  expect(isGateApproved(t.f, ref, "B")).toBe(true);
  writeFileSync(join(t.f.root, "customers.csv"), "domain\nacme.com\nnorthbeam.io\nlatecustomer.io\n");
  saveSuppressionList(t.f, "acme", readSuppressionCsv("customers", join(t.f.root, "customers.csv")));
  expect(isGateApproved(t.f, ref, "B")).toBe(false);
  // And Publish itself puts nothing live on the old list.
  expect(runPublish(t.f, loadPlay(t.f, ref))).toMatchObject({ ok: false, error: expect.stringContaining("Suppression list changed after Build (customers)") });
}, 60_000);
