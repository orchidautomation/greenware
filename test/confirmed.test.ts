import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, extractTestRuns } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { playLine, showJson } from "../src/cli/views.ts";
import { landedText } from "../src/cli/decide.ts";
import { forReader } from "../src/cli/next-words.ts";
import { confirmedChecks, confirmedLine, confirmedLines, confirmedOpening, noteConfirmed, planHash, playNow, wholeErrors } from "../src/core/confirmed.ts";
import { isRealOrigin } from "../src/core/coverage.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { acceptanceIds, acceptanceWhy, gateBCoverage } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { nextStep } from "../src/core/next.ts";
import { ledgerPath } from "../src/core/ledger.ts";
import { evidenceSection } from "../src/core/made-events.ts";
import { saveMadeEvents } from "../src/core/made-guard.ts";
import { notePersonRows } from "../src/core/person-rows.ts";
import { createPlay, loadPlay, playDir, type PlayRef, refString, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateBlock, inShort } from "../src/core/gate-block.ts";
import { gateBReport, gateReviewLines } from "../src/core/review.ts";
import type { PlayState, Verification } from "../src/core/schemas.ts";
import { personRowFiles } from "../src/core/test-rows.ts";
import { stepTestRefusal } from "../src/core/trigger-plan.ts";
import { confirmGuide, endOf, reportHash, restsOn, testRunsOf, verifyRunEvidence, verifySources, whereStopped } from "../src/core/verify-evidence.ts";
import { maestroMessage } from "../src/herdr/maestro.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { detailLines } from "../src/tui/model.ts";
import { approvedAtGateA, auditedPlay, decideConfirmed as decideGate, decideShown, type TempFactory, tempFactory } from "./helpers.ts";

// ORCHID-782: a play in which nothing was confirmed on a real record says so first, everywhere, and counts apart what
// was confirmed another way.

const temps: TempFactory[] = [];
afterEach(() => temps.splice(0).forEach((t) => t.cleanup()));

type Status = Verification["verdicts"][number]["status"];
interface Check { statement?: string; kind?: string; tool?: string; pathNode?: string; status?: Status; cite?: boolean; evidence?: string }

const OK = "def handler(context):\n    return {\"ok\": True}\n";
const FAILS = "def handler(context):\n    raise ValueError(\"the query can't be read\")\n";
const ASSUMES = "def handler(context):\n    return {\"items\": [{\"simulatorAssumption\": \"ASSUMED: a blank Id is kept by NOT IN (SELECT …)\"}]}\n";
/** Real rows fail here; the events Greenware made pass. */
const ONLY_MADE = "def handler(context):\n    if not context.get_input(\"made\"):\n        raise ValueError(\"no owner\")\n    return {\"ok\": True}\n";
const NODE_TEST = "gw clay workflows nodes test";

type Answer = { exitCode: number; stdout: string; stderr: string };
/** Simulated Clay's answers, changed by `change` for as long as `then` runs. */
async function answering<T>(change: (args: readonly string[], r: Answer) => Answer, then: () => Promise<T>): Promise<T> {
  const exec = ClayTwin.prototype.exec;
  ClayTwin.prototype.exec = function (this: ClayTwin, ...call: Parameters<ClayTwin["exec"]>) {
    const r = exec.call(this, ...call);
    return r && { ...r, ...change(call[0], r) };
  } as typeof exec;
  try {
    return await then();
  } finally {
    ClayTwin.prototype.exec = exec;
  }
}

/**
 * A play at the end of Verify on a weekly audience trigger → "Find wins" → "Rank", its real rows run through the draft,
 * and one verdict for each of `checks`. `ranked` is whether Verify tested "Rank" alone. `made`: "Rank" fails the real rows
 * and passes three events Greenware made, and a check that cites rows cites all six. `then` runs before the engine reads it.
 * `csv`: the rows are three invented companies in a file the agent uploads. `copied`: Clay lists the rows as copies of a run.
 * `failed`: the runs that end failed at "Rank", with this error, by place; `extra` adds a first run of row 1 that the
 * report leaves out, and `unreadable` makes that one's read fail. `again`: every row is run a second time, and the report
 * cites that run alone; `failedAgain` are the rows that fail then too. `rank`: what that second run, which finishes, says
 * of "Rank" for each row: it was skipped, it failed all the same, or (`unlisted`) Clay lists no step at all.
 */
async function verified(o: { first?: string; ranked?: boolean; checks: Check[]; citeRuns?: boolean; made?: boolean; csv?: boolean; copied?: boolean; failed?: number[]; error?: string; extra?: boolean; unreadable?: boolean; again?: boolean; failedAgain?: number[]; rank?: readonly ("skipped" | "failed" | "unlisted" | undefined)[]; then?: (dir: string, f: TempFactory["f"], ref: PlayRef) => void }) {
  const t = tempFactory();
  temps.push(t);
  const { f } = t;
  const ref = createPlay(f, "acme", "weekly wins");
  const as = (stage: "build" | "verify") => ({ factory: f, client: loadClient(f, "acme"), play: ref, mode: "twin" as const, stage });
  const run = <T>(stage: "build" | "verify", ...args: string[]): T => {
    const r = clayx(args, as(stage));
    expect({ args: args.slice(0, 3), exit: r.exitCode, error: r.exitCode ? r.stderr : "" }).toMatchObject({ exit: 0 });
    return r.json as T;
  };
  const wf = run<{ id: string }>("build", "workflows", "create", "--name", "Weekly wins").id;
  const trigger = run<{ resourceId: string }>("build", "workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: o.csv ? "csv_upload" : "audience_scheduled" })).resourceId;
  if (o.csv) {
    writeFileSync(join(playDir(f, ref), "leads.csv"), "domain,name\nmadeup-one.io,One\nmadeup-two.io,Two\nmadeup-three.io,Three\n");
    run("build", "workflows", "triggers", "csv", "upload", trigger, "--file", "leads.csv");
  }
  run("verify", "workflows", "test-data", "seed", wf, "--trigger", trigger);
  const start = run<{ summary: { triggers: { nodeId: string }[] } }>("build", "workflows", "graph", "get", wf).summary.triggers[0]!.nodeId;
  const node = (name: string, code: string, after: string, more: object = {}) => run<{ nodeId: string }>("build", "workflows", "nodes", "create", wf, "--input", JSON.stringify({ name, nodeType: "code", code, incomingEdges: [{ sourceNode: after }], ...more })).nodeId;
  const first = node("Find wins", o.first ?? OK, start);
  const rank = o.made ? node("Rank", ONLY_MADE, first, { inputSchema: { type: "object", properties: { made: { type: "string", sourceNodeId: start, sourcePath: "$.made" } } } }) : node("Rank", OK, first);
  const snapshotId = run<{ data: { id: string }[] }>("build", "workflows", "snapshots", "list", wf).data[0]!.id;
  const dir = playDir(f, ref);
  writeFileSync(join(dir, "snapshot.json"), JSON.stringify(signRecord(f.root, {
    play: refString(ref), workflowId: wf, snapshotId, takenAt: new Date().toISOString(), estimatedCredits: null,
    triggerSettings: { [trigger]: { triggerType: "audience_scheduled" } },
    draftNodes: { [first]: { name: "Find wins", hash: "a", nodeType: "code", from: [start] }, [rank]: { name: "Rank", hash: "b", nodeType: "code", from: [first] } },
  })));
  const real = run<{ data: { id: string; origin: string }[] }>("verify", "workflows", "test-data", "list", wf, "--trigger", trigger).data.filter((r) => isRealOrigin(r.origin)).map((r) => r.id).slice(0, 3);
  expect(real).toHaveLength(3);
  const ran = (row: string) => extractTestRuns(run("verify", "workflows", "test-data", "run", wf, "--trigger", trigger, "--rows", row)).map((r) => ({ runId: r.runId, rowId: r.rowId! }));
  // One at a time: a run that failed at once cost nothing, so it measures nothing for a bigger call.
  const runs = real.flatMap((row) =>
    ran(row));
  // Clay's answers, changed on the way: the simulator fails a step for every row or none, and copies no row of a run.
  const failing = new Set((o.failed ?? []).map((i) => runs[i]!.runId));
  const ranked = new Map<string, "skipped" | "failed" | "unlisted">();
  if (o.again) {
    const second = real.flatMap(ran);
    for (const i of o.failedAgain ?? []) failing.add(second[i]!.runId);
    for (const [i, how] of (o.rank ?? []).entries()) if (how) ranked.set(second[i]!.runId, how);
    runs.splice(0, runs.length, ...second);
  }
  const [skipped] = o.extra ? runs.splice(0, 1, ...ran(real[0]!)) : [];
  const answer = (args: readonly string[], r: { exitCode: number; stdout: string; stderr: string }) => {
    const command = args.slice(0, 3).join(" ");
    if (command === "workflows runs get" && o.unreadable && args.includes(skipped!.runId)) return { exitCode: 6, stdout: "", stderr: JSON.stringify({ error: { code: "not_found", message: "no such run" } }) };
    if (command === "workflows runs get" && args.some((a) => failing.has(a))) {
      const json = JSON.parse(r.stdout);
      Object.assign(json, { status: "failed", error: o.error ?? "ValueError: no owner" });
      for (const n of json.nodes ?? []) if (n.nodeId === rank) Object.assign(n, { status: "failed", errors: [o.error ?? "ValueError: no owner"] });
      return { ...r, stdout: JSON.stringify(json) };
    }
    const how = command === "workflows runs get" ? ranked.get(args[3]!) : undefined;
    if (how) {
      const json = JSON.parse(r.stdout);
      if (how === "unlisted") json.nodes = [];
      for (const n of json.nodes ?? []) if (n.nodeId === rank) n.status = how;
      return { ...r, stdout: JSON.stringify(json) };
    }
    if (command === "workflows test-data list" && o.copied) {
      const json = JSON.parse(r.stdout);
      for (const row of json.data) row.origin = "run";
      return { ...r, stdout: JSON.stringify(json) };
    }
    return r;
  };
  const made: string[] = [];
  if (o.made) {
    const before = new Set(run<{ data: { id: string }[] }>("verify", "workflows", "test-data", "list", wf, "--trigger", trigger).data.map((r) => r.id));
    run("verify", "workflows", "test-data", "add", wf, "--trigger", trigger, "--rows", JSON.stringify([1, 2, 3].map((n) => ({ label: `made ${n}`, inputs: { made: `yes ${n}` } }))));
    made.push(...run<{ data: { id: string }[] }>("verify", "workflows", "test-data", "list", wf, "--trigger", trigger).data.map((r) => r.id).filter((id) => !before.has(id)));
    expect(made).toHaveLength(3);
    saveMadeEvents(f, ref, { at: new Date().toISOString(), workflowId: wf, source: "records", key: "k", events: made.map((rowId) => ({ triggerId: trigger, branch: "b", recordId: 1, label: "made", digest: "d", rowId })), earlier: [] });
    for (const row of made) runs.push(...ran(row));
  }
  if (o.ranked) run("verify", "workflows", "nodes", "test", wf, rank, "--inputs", "{}");
  writeFileSync(join(dir, "plan.md"), "# Plan\n\n## Graph\n| Node | Type | Goes to |\n|---|---|---|\n| audience_scheduled | trigger | Find wins |\n| Find wins | code | Rank |\n| Rank | code | — |\n");
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ triggers: [{ name: "weekly", need: "sweep", type: "audience_scheduled", recordOrigin: "record" }], fields: [], audiences: [], records: [], external: [] }));
  const checks = o.checks.concat(Array.from({ length: Math.max(0, 3 - o.checks.length) }, () => ({ status: "unverified" as const })));
  writeFileSync(join(dir, "contract.json"), JSON.stringify({ schema: "greenware.contract/v1", play: refString(ref), assertions: checks.map((c, i) => (
    { id: `A${i + 1}`, statement: c.statement ?? "The cap keeps the ten highest-ranked", kind: c.kind ?? "deterministic", evidence: "runs", tool: c.tool ?? "gw clay workflows test-data run", pathNode: c.pathNode ?? "Rank", ...(c.kind === "holdout" ? { threshold: "x >= 1" } : {}) }
  )) }));
  writeFileSync(join(dir, "verification.json"), JSON.stringify({ snapshotId, realRecordsTested: 3, runs: o.citeRuns === false ? [] : runs, verdicts: checks.map((c, i) => (
    { id: `A${i + 1}`, status: c.status ?? "passed", nodeId: c.pathNode === "Find wins" ? first : rank, rowIds: c.cite ? [...real, ...made] : [], evidence: c.evidence ?? "seen" }
  )) }));
  const play = savePlay(f, { ...loadPlay(f, ref), stage: "verify" });
  o.then?.(dir, f, ref);
  const errors = (await answering(answer, () => verifyRunEvidence(f, play))).join("\n");
  const report = JSON.parse(readFileSync(join(dir, "verification.json"), "utf8")) as Verification;
  return { f, ref, play, dir, errors, report, trigger, workflowId: wf, rows: real };
}

describe("a step test is its own result (ORCHID-782)", () => {
  test("a node test of a code step confirms a deterministic claim about its logic, and is recorded as step_tested whatever Verify called it", async () => {
    for (const status of ["passed", "step_tested"] as const) {
      const v = await verified({ ranked: true, checks: [{ tool: NODE_TEST, status }] });
      expect(v.errors).toBe("");
      expect(v.report.verdicts[0]).toMatchObject({ status: "step_tested" });
      expect(v.report.verdicts[0]!.confirmedBy).toBeUndefined();
    }
  }, 60_000);

  test("rows that did go through the step make it a pass on real records", async () => {
    const v = await verified({ ranked: true, checks: [{ tool: NODE_TEST, cite: true }] });
    expect(v.errors).toBe("");
    expect(v.report.verdicts[0]).toMatchObject({ status: "passed", confirmedBy: "records" });
  }, 60_000);

  test("it is refused without the test on this draft, and unless the contract asks for one", async () => {
    expect((await verified({ checks: [{ tool: NODE_TEST, status: "step_tested" }] })).errors).toContain("ran no successful `workflows nodes test`");
    expect((await verified({ ranked: true, checks: [{ status: "step_tested" }] })).errors).toContain("its contract tool isn't `workflows nodes test`");
  }, 60_000);

  test("what a step test can stand for", () => {
    const claim = (statement: string, kind = "deterministic", tool = NODE_TEST) => ({ statement, kind, tool });
    expect(stepTestRefusal(claim("No AE is assigned more than 10 companies and the highest-ranked are kept"), ["code"])).toBeNull();
    expect(stepTestRefusal(claim("A held candidate emits its exact reason"), ["conditional", "code"])).toBeNull();
    expect(stepTestRefusal(claim("A held candidate emits its exact reason"), ["agent"])).toContain("code or conditional");
    expect(stepTestRefusal(claim("A held candidate emits its exact reason"), [undefined])).toContain("code or conditional");
    expect(stepTestRefusal(claim("A held candidate emits its exact reason", "holdout"), ["code"])).toContain("holdout");
    expect(stepTestRefusal(claim("A held candidate emits its exact reason", "deterministic", "gw clay workflows code test"), ["code"])).toContain("nodes test");
  });

  test("no wording is judged: who a play reaches and where it writes is a step test too, and always needs the person's reason", async () => {
    // Words a list would miss, and words one would catch.
    const statements = ["Customers are filtered", "Known customers are never emailed", "Leads are pushed to HubSpot", "The call is logged in the CRM", "Known customers are excluded"];
    // One check on real records doesn't switch the reason off for the others.
    const v = await verified({ ranked: true, checks: [...statements.map((statement) => ({ tool: NODE_TEST, statement })), { tool: "gw clay workflows graph get", status: "unverified" as const }, { cite: true }] });
    expect(v.errors).toBe("");
    const coverage = gateBCoverage(v.f, v.play);
    expect(coverage).toMatchObject({ weak: { step_test: ["A1", "A2", "A3", "A4", "A5"] }, unverifiedIds: ["A6"], requiresAcceptance: true });
    expect(acceptanceWhy(coverage).join("; ")).toBe("1/7 assertions unverified (A6); A1, A2, A3, A4, A5 are confirmed only by step tests on made-up inputs");
    // One reason covers all of them, named at Gate B, and the command already asks for it.
    expect(acceptanceIds(coverage)).toEqual(["A6", "A1", "A2", "A3", "A4", "A5"]);
    const text = gateReviewLines(v.f, { ...v.play, stage: "gate_b", status: "gate" }, "B").map((l) => l.text).join("\n");
    expect(text).toContain('A1, A2, A3, A4, A5 are confirmed only by step tests on made-up inputs: --accept-unverified "Accepted without confirmation on real records: A6, A1, A2, A3, A4, A5"');
  }, 60_000);

  test("a single unverified check needs the reason, whatever its share; a play with every check confirmed needs none", async () => {
    const all = Array.from({ length: 9 }, () => ({ cite: true }));
    const v = await verified({ checks: [...all, { status: "unverified" }] });
    expect(gateBCoverage(v.f, v.play)).toMatchObject({ unverifiedIds: ["A10"], exceedsShare: false, requiresAcceptance: true });
    edit(v, "verification.json", (r) => { r.verdicts.pop(); });
    expect(gateBCoverage(v.f, v.play)).toMatchObject({ requiresAcceptance: false });
  }, 60_000);

  test("Verify is told what can confirm each check", async () => {
    const v = await verified({ checks: [{ tool: "gw clay workflows graph get" }, { tool: NODE_TEST }, { tool: "gw clay workflows code test" }, {}].map((c) => ({ ...c, status: "unverified" as const })) });
    const guide = confirmGuide(v.f, v.play);
    expect(guide).toContain("- A1: the graph. Read it in full; no row is needed.");
    expect(guide).toMatch(/- A2: a test of the step alone .*`step_tested`; or 3 real rows/);
    expect(guide).toContain("- A3: 3 real rows that finish \"Rank\". A step test can't confirm it: its contract tool isn't");
    expect(guide).toContain("- A4: 3 real rows that finish \"Rank\".");
  }, 60_000);
});

describe("a real record confirms only what it reached (ORCHID-782)", () => {
  test("real rows that fail at the step, cited beside made events that pass it, confirm nothing on real records", async () => {
    const v = await verified({ made: true, checks: [{ cite: true }, { cite: true }, { cite: true }] });
    expect(v.errors).toBe("");
    expect(v.report.verdicts.map((x) => x.confirmedBy)).toEqual(["made_events", "made_events", "made_events"]);
    expect(confirmedLines(v.f, v.play).join("\n")).toMatch(/^Nothing was confirmed on real records: 0 of 3 checks, though 3 real records were tested\.\nIt stopped at "Rank": all 3 real records that were run failed there \(ValueError, run wfr_\w+: gw show \S+ has the whole error\)\.\nOf the 3 checks: 3 on events Greenware made\./);
  }, 60_000);

  test("a run whose steps can't be read leaves the check unconfirmed, and Gate B says why and asks for the reason", async () => {
    const twin = ClayTwin.prototype.exec;
    const v = await (async () => {
      ClayTwin.prototype.exec = function (this: ClayTwin, ...call: Parameters<ClayTwin["exec"]>) {
        return call[0].slice(0, 3).join(" ") === "workflows runs steps" ? { exitCode: 80, stdout: "", stderr: "twin_unsupported" } : twin.call(this, ...call);
      } as typeof twin;
      try {
        return await verified({ checks: [{ cite: true }, { cite: true }, { cite: true }] });
      } finally {
        ClayTwin.prototype.exec = twin;
      }
    })();
    expect(v.errors).toBe("");
    expect(confirmedChecks(v.f, v.play)!.by).toMatchObject({ records: [], unread: ["A1", "A2", "A3"] });
    expect(gateBCoverage(v.f, v.play)).toMatchObject({ weak: { unread: ["A1", "A2", "A3"] }, requiresAcceptance: true });
    expect(gateReviewLines(v.f, { ...v.play, stage: "gate_b", status: "gate" }, "B").map((l) => l.text).join("\n")).toMatch(/Greenware couldn't read the steps of run \S+, so it can't say what simulated Clay assumed in them/);
  }, 60_000);
});

const atGateB = (v: { f: TempFactory["f"]; play: PlayState }): PlayState => {
  const report = join(playDir(v.f, v.play), "verification.md");
  if (!existsSync(report)) writeFileSync(report, "# Verification\n");
  return auditedPlay(v.f, { ...v.play, stage: "gate_b", status: "gate" });
};
/** What stands beside the prompt that approves it. */
const beside = (v: { f: TempFactory["f"]; play: PlayState }) => gateBlock(v.f, atGateB(v), "B").beside ?? [];
/** What Gate B says under VERDICT, right after what stands to be read first. */
const verdict = (f: TempFactory["f"], play: PlayState) => {
  const all = gateReviewLines(f, play, "B").map((l) => ({ ...l, text: l.text.trim() }));
  return all.slice(all.findIndex((l) => l.text === "VERDICT") + 1);
};
const reviewText = (v: { f: TempFactory["f"]; play: PlayState }) => gateReviewLines(v.f, atGateB(v), "B").map((l) => l.text).join("\n");
const THREE = [{ cite: true }, { cite: true }, { cite: true }];

describe("rows nobody can show are the client's own don't count as real records (ORCHID-782)", () => {
  const FILE = "on a file Greenware can't show is the client's own";
  test("three invented companies in a CSV the agent uploaded: the first line says so, and a reason is needed", async () => {
    const v = await verified({ csv: true, checks: THREE });
    expect(v.errors).toBe("");
    expect(v.report).toMatchObject({ realRecordsTested: 0, csvRows: { rows: 3, files: ["leads.csv"] } });
    expect(v.report.verdicts.map((x) => x.confirmedBy)).toEqual(["file", "file", "file"]);
    expect(confirmedLines(v.f, v.play)[0]).toBe(`Nothing was confirmed on real records: 0 of 3 checks, and no real record was tested; 3 checks passed ${FILE}.`);
    expect(gateBCoverage(v.f, v.play)).toMatchObject({ weak: { file: ["A1", "A2", "A3"] }, requiresAcceptance: true });
    const text = reviewText(v);
    expect(text).toContain(`A1, A2, A3 passed only ${FILE}: --accept-unverified "Accepted without confirmation on real records: A1, A2, A3"`);
    expect(text).toContain("3 of the tested rows are from a CSV file that an agent named and uploaded");
    expect(nextStep(v.f, atGateB(v)).reason).not.toContain("confirmed on real records.");
    // Verify's own report opens with the same, and calls no such row a real record.
    expect(evidenceSection(v.f, v.play, verifySources(v.f, v.play))).toContain("3 test rows were run: 3 rows of a file Greenware can't show is the client's own.");
    // A play verified before the engine wrote what each check rests on, on live Clay: its file rows count no more than now.
    edit(v, "verification.json", (r) => { for (const x of r.verdicts) delete x.confirmedBy; });
    v.f.config.clay = "live";
    expect(confirmedChecks(v.f, v.play)!.by).toMatchObject({ records: [], file: ["A1", "A2", "A3"] });
  }, 60_000);

  test("rows copied from a run are the same, and a person's own test-rows file counts", async () => {
    const v = await verified({ copied: true, checks: THREE });
    expect(v.errors).toBe("");
    expect(v.report).toMatchObject({ realRecordsTested: 0, runRows: 3 });
    expect(confirmedLines(v.f, v.play)[0]).toContain("; 3 checks passed on rows copied from earlier runs, which Greenware can't show are the client's own.");
    expect(gateBCoverage(v.f, v.play)).toMatchObject({ weak: { copied: ["A1", "A2", "A3"] }, requiresAcceptance: true });

    const own = await verified({ csv: true, checks: THREE, then: (dir, f, ref) => {
      mkdirSync(join(dir, "test-rows"), { recursive: true });
      writeFileSync(join(dir, "test-rows", "weekly.csv"), readFileSync(join(dir, "leads.csv"), "utf8"));
      notePersonRows(f, ref, personRowFiles(dir)); // as a stage starts
    } });
    expect(own.errors).toBe("");
    expect(own.report).toMatchObject({ realRecordsTested: 3, ownRows: 3 });
    expect(confirmedLines(own.f, own.play)).toEqual(["3 of 3 checks were confirmed on real records."]);
    expect(gateBCoverage(own.f, own.play).requiresAcceptance).toBe(false);
    // The same file, written by the agent in the person's folder, is nobody's word.
    const forged = await verified({ csv: true, checks: THREE, then: (dir) => {
      mkdirSync(join(dir, "test-rows"), { recursive: true });
      writeFileSync(join(dir, "test-rows", "weekly.csv"), readFileSync(join(dir, "leads.csv"), "utf8"));
    } });
    expect(forged.report).toMatchObject({ realRecordsTested: 0, csvRows: { rows: 3 } });
    // Rows a person added themselves, which Greenware's own receipt names, count too.
    const added = await verified({ csv: true, checks: THREE, then: (dir, f, ref) => {
      const rows = [...new Set((JSON.parse(readFileSync(join(dir, "verification.json"), "utf8")) as Verification).runs.map((r) => r.rowId))];
      appendFileSync(ledgerPath(f, "acme"), `${JSON.stringify({ ts: new Date().toISOString(), play: refString(ref), stage: "human", mode: "twin", operation: "add", args: ["workflows", "test-data", "add", "wf"], class: "write", exitCode: 0, personRows: rows })}\n`);
    } });
    expect(added.errors).toBe("");
    expect(added.report.realRecordsTested).toBe(3);
    expect(evidenceSection(added.f, added.play, verifySources(added.f, added.play))).toContain("3 rows a person supplied");
  }, 60_000);

  test("what a pass rests on is the least anybody can vouch for, once too few of its rows are real", () => {
    expect(restsOn(["real", "real", "real", "file"], 3)).toBe("records");
    expect(restsOn(["real", "real", "file"], 3)).toBe("file");
    expect(restsOn(["real", "copied", "other"], 3)).toBe("copied");
    expect(restsOn(["real", "real", "other"], 3)).toBe("made_events");
  });
});

/** What Gate B's line says of the error: its kind and its run, and never its words (ORCHID-744). */
const at = (v: { report: Verification; ref: PlayRef }, kind = "ValueError, ") => `${kind}run ${v.report.stopped!.runId}: gw show ${refString(v.ref)} has the whole error`;

describe("a test run that failed is said straight after the first line (ORCHID-782)", () => {
  const FIRST = "3 of 3 checks were confirmed on real records.";
  // "Find wins" finished for all three, so its checks are confirmed; "Rank" after it failed one of them.
  const reached = THREE.map((c) => ({ ...c, pathNode: "Find wins" }));

  test("one of three real records failed at \"Rank\": everywhere the first line is, the warning is", async () => {
    const v = await verified({ failed: [0], checks: reached });
    expect(v.errors).toBe("");
    expect(v.report.stopped).toMatchObject({ step: "Rank", rows: 1, of: 3, first: false });
    const WARNING = `It stopped at "Rank": 1 of the 3 real records that were run failed there (${at(v)}).`;
    expect(confirmedOpening(v.f, v.play)).toEqual([FIRST, WARNING]);
    expect(confirmedLines(v.f, v.play)).toEqual([FIRST, WARNING]);
    const play = atGateB(v);
    expect(verdict(v.f, play).slice(0, 2)).toMatchObject([{ text: FIRST, tone: "good" }, { text: WARNING, tone: "warn" }]);
    approvedAtGateA(v.f, v.play);
    expect(nextStep(v.f, savePlay(v.f, { ...play, verifiedReportHash: reportHash(v.f, v.play) })).reason).toContain(`word for word: "${FIRST} ${WARNING.replaceAll('"', '\\"')}" Then `);
    // A message kept with the first line alone, or with neither, is shown with both.
    for (const statusMessage of [`Gate B: ${FIRST} · approve publishing wf_1`, "Gate B: approve publishing wf_1"]) {
      const old = { ...play, statusMessage };
      expect(playNow(v.f, old).statusMessage).toBe(`Gate B: ${FIRST} · ${WARNING} · approve publishing wf_1`);
      expect(maestroMessage(v.f, old, 0)!.text).toContain(WARNING);
      expect(showJson(v.f, old).statusMessage).toContain(WARNING);
    }
    expect(evidenceSection(v.f, v.play, verifySources(v.f, v.play))).toStartWith(`${FIRST} ${WARNING}`);
    mkdirSync(join(v.dir, "deliverables"), { recursive: true });
    writeFileSync(join(v.dir, "deliverables", "README.md"), "# Weekly wins\n");
    noteConfirmed(v.f, v.play);
    expect(readFileSync(join(v.dir, "deliverables", "README.md"), "utf8")).toContain(`**${FIRST}**\n\n${WARNING}`);
  }, 60_000);

  test("a failed run Verify left out of its report is counted, though the same record passed later", async () => {
    const v = await verified({ failed: [0], extra: true, checks: reached });
    expect(v.errors).toBe("");
    expect(v.report.runs).toHaveLength(3);
    expect(v.report.stopped).toMatchObject({ step: "Rank", rows: 1, of: 3 });
    // Three passed at the end, so the failure isn't an open problem.
    expect(confirmedOpening(v.f, v.play)[1]).toBe(`It stopped at "Rank": 1 of the 3 real records that were run failed there (${at(v)}). It passed in a later run.`);
  }, 60_000);

  test("records that failed once and passed when Verify ran them again are said to have passed; one that still fails is not", async () => {
    const fixed = await verified({ failed: [0, 1, 2], again: true, checks: THREE });
    expect(fixed.errors).toBe("");
    expect(confirmedOpening(fixed.f, fixed.play)).toEqual([FIRST, `It stopped at "Rank": all 3 real records that were run failed there (${at(fixed)}). All 3 of them passed in a later run.`]);
    expect(beside(fixed)).toContain("3 of 3 real records failed in testing, and passed in a later run");

    const part = await verified({ failed: [0, 1, 2], again: true, failedAgain: [2], checks: reached });
    expect(part.errors).toBe("");
    expect(part.report.stopped).toMatchObject({ rows: 3, of: 3, passedLater: 2 });
    expect(confirmedOpening(part.f, part.play)[1]).toBe(`It stopped at "Rank": all 3 real records that were run failed there (${at(part)}). 2 of them passed in a later run; 1 has not passed since.`);
    expect(beside(part)).toContain("3 of 3 real records failed in testing, and 1 has not passed since");
  }, 60_000);

  test("a later run that finished without completing the step the record failed at is no pass", async () => {
    const stopped = (v: Awaited<ReturnType<typeof verified>>) => `It stopped at "Rank": 1 of the 3 real records that were run failed there (${at(v)}).`;
    const now = async (rank: "skipped" | "failed" | "unlisted") => {
      const v = await verified({ failed: [0], again: true, rank: [rank], checks: [{ status: "unverified" }] });
      expect(v.errors).toBe("");
      // Still open: no short form says it passed, and publishing asks for the person's reason.
      expect(beside(v)).toContain("1 of 3 real records failed in testing");
      expect(gateBCoverage(v.f, v.play).requiresAcceptance).toBe(true);
      return confirmedOpening(v.f, v.play)[1]!.replace(stopped(v), "STOPPED");
    };
    expect(await now("skipped")).toBe('STOPPED In a later run it didn\'t reach "Rank".');
    expect(await now("failed")).toBe("STOPPED");
    expect(await now("unlisted")).toBe("STOPPED");

    const all = await verified({ failed: [0, 1, 2], again: true, rank: ["skipped", "skipped", "skipped"], checks: reached });
    expect(confirmedOpening(all.f, all.play)[1]).toEndWith(`(${at(all)}). In a later run they didn't reach "Rank".`);
    const some = await verified({ failed: [0, 1, 2], again: true, rank: ["skipped", "failed"], checks: reached });
    expect(some.report.stopped).toMatchObject({ rows: 3, passedLater: 1, notReached: 1 });
    expect(confirmedOpening(some.f, some.play)[1]).toEndWith(`(${at(some)}). 1 of them passed in a later run; 2 have not passed since: in a later run 1 of those didn't reach "Rank".`);
  }, 90_000);

  test("the popup's short warnings name failed records, unread runs, and checks nobody can vouch for", async () => {
    const short = beside;
    const v = await verified({ failed: [0], checks: reached });
    expect(short(v)).toContain("1 of 3 real records failed in testing");
    expect(short(v)).not.toContain("nothing was confirmed on real records");
    expect(short(v).join()).not.toContain("confirmed only");
    edit(v, "verification.json", (r) => { r.runsUnread = 2; r.stopped.others = { rows: 1, of: 2 }; });
    expect(short(v)).toContain("1 of 2 other test rows failed in testing");
    expect(short(v)).toContain("2 test runs couldn't be read");
    edit(v, "verification.json", (r) => { r.verdicts[0].status = "step_tested"; r.verdicts[1].confirmedBy = "file"; r.verdicts[2].confirmedBy = "copied"; });
    expect(short(v)).toContain("1 check confirmed only by a step test");
    expect(short(v)).toContain("1 check passed only on a file nobody vouched for");
    expect(short(v)).toContain("1 check passed only on rows copied from earlier runs");
    edit(v, "verification.json", (r) => { r.verdicts[0] = { ...r.verdicts[0], status: "passed", unread: "x" }; delete r.stopped; delete r.runsUnread; });
    expect(short(v)).toContain("1 check passed on something Greenware couldn't read");
    expect(short(v).join()).not.toContain("in testing");
    // Three of three rest on something else than a real record, and the first of the short warnings says so.
    expect(inShort(gateBlock(v.f, atGateB(v), "B")).says).toStartWith("Nothing was confirmed on real records");
  }, 60_000);

  test("the line to say word for word is quoted whole, and never holds what the step said", async () => {
    const v = await verified({ failed: [0], error: 'no field "Owner" Then nothing', checks: reached });
    expect(v.errors).toBe("");
    approvedAtGateA(v.f, v.play);
    const { reason } = nextStep(v.f, savePlay(v.f, { ...atGateB(v), verifiedReportHash: reportHash(v.f, v.play) }));
    const quoted = /word for word: ("(?:[^"\\]|\\.)*") Then /.exec(reason)?.[1];
    const said = confirmedOpening(v.f, v.play).join(" ");
    expect(JSON.parse(quoted!)).toBe(said);
    expect(said).toContain(`(${at(v, "")})`);
    expect(said).not.toContain("Then nothing");
    // A person at the terminal reads it as it is.
    expect(forReader({ reason, command: null } as never).reason).toStartWith(`${said} Then: Gate B is your decision`);
  }, 60_000);

  test("an error's words are in no saved file but the play's private one, without its control characters", async () => {
    const v = await verified({ failed: [0], error: "\u001b[31mValueError: no\u0007 owner for pat@example.com\u202e\u001b]0;title\u0007", checks: reached });
    expect(v.errors).toBe("");
    expect(v.report.stopped).not.toHaveProperty("error");
    expect(wholeErrors(v.f, v.play)).toEqual([`Kept on this computer, in no file git takes: "Rank" stopped in run ${v.report.stopped!.runId} with: ValueError: no owner for pat@example.com`]);
    // One an earlier Greenware saved as it was.
    edit(v, "verification.json", (r) => { r.stopped = { step: "Ra\u001b[2Jnk", rows: 1, of: 3, first: false, error: "KeyError: 'pat@example.com'" }; });
    mkdirSync(join(v.dir, "deliverables"), { recursive: true });
    writeFileSync(join(v.dir, "deliverables", "README.md"), "# Weekly wins\n");
    noteConfirmed(v.f, v.play);
    const readme = readFileSync(join(v.dir, "deliverables", "README.md"), "utf8");
    expect(readme).toContain('It stopped at "Rank": 1 of the 3 real records that were run failed there (KeyError).');
    expect(readme).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]|pat@/);
    // The message it left at Gate B had the words too.
    const old = { ...atGateB(v), statusMessage: `Gate B: ${FIRST} · It stopped at "Rank": 1 of the 3 real records that were run failed there (KeyError: 'pat@example.com'). · approve publishing wf_1` };
    expect(playNow(v.f, old).statusMessage).toBe(`Gate B: ${FIRST} · It stopped at "Rank": 1 of the 3 real records that were run failed there (KeyError). · approve publishing wf_1`);
  }, 60_000);

  test("a test on simulated Clay is no run of a live draft: a play rehearsed there keeps that workflow, and may run it again", async () => {
    const v = await verified({ checks: reached });
    const since = Date.now(); // the play has moved to live Clay, and its draft there was just recorded
    const r = clayx(["workflows", "test-data", "run", v.workflowId, "--trigger", v.trigger, "--rows", v.rows[0]!], { factory: v.f, client: loadClient(v.f, "acme"), play: v.ref, mode: "twin", stage: "verify" });
    expect(r.exitCode).toBe(0);
    const cut = { phase: "started", callId: "c1", ts: new Date().toISOString(), deadline: "2020-01-01T00:00:00.000Z", play: refString(v.ref), stage: "verify", mode: "twin", args: ["workflows", "test-data", "run", v.workflowId, "--rows", "r1,r2"], class: "spend", pid: 1, host: "elsewhere" };
    appendFileSync(ledgerPath(v.f, "acme"), `${JSON.stringify(cut)}\n`);
    const here = testRunsOf(v.f, v.play, since);
    expect(here.runs.filter((x) => x.at >= since)).toHaveLength(1);
    expect(here.unnamed).toBe(2);
    v.f.config.clay = "live";
    expect(testRunsOf(v.f, v.play, since)).toEqual({ runs: [], unnamed: 0 });
  }, 60_000);

  test("a run that can't be read is counted as unread, and so is one Clay never named", async () => {
    const v = await verified({ extra: true, unreadable: true, checks: reached });
    expect(v.errors).toBe("");
    expect(v.report.stopped).toBeUndefined();
    expect(confirmedOpening(v.f, v.play)).toEqual([FIRST, "Greenware couldn't read 1 test run on this draft, so it can't say how it ended."]);
    const u = await verified({ checks: reached, then: (_, f, ref) => {
      const call = (over: object) => appendFileSync(ledgerPath(f, "acme"), `${JSON.stringify({ ts: new Date().toISOString(), play: refString(ref), stage: "verify", mode: "twin", args: ["workflows", "test-data", "run", "wf", "--rows", "r1,r2"], class: "spend", exitCode: 1, started: null, ...over })}\n`);
      call({});
      // Another play's, a refused one and a step test aren't test runs of this draft.
      call({ play: "acme/other" });
      call({ started: undefined, denied: "refused" });
      call({ args: ["workflows", "nodes", "test", "wf", "n1"] });
      call({ ts: "2020-01-01T00:00:00.000Z" });
    } });
    expect(u.errors).toBe("");
    expect(u.report.runsUnread).toBe(2);
    expect(confirmedOpening(u.f, u.play)[1]).toBe("Greenware couldn't read 2 test runs on this draft, so it can't say how they ended.");
  }, 60_000);

  test("an error that holds a secret is neither saved nor shown", async () => {
    const secret = ["sk", "ant", "api03", "x7Qm2".repeat(8)].join("-");
    const v = await verified({ failed: [0], error: `401 for key ${secret}`, checks: reached });
    expect(v.errors).toBe("");
    expect(readFileSync(join(v.dir, "verification.json"), "utf8")).not.toContain(secret);
    expect(wholeErrors(v.f, v.play)[0]).toEndWith(" with: 401 for key …");
    expect(readFileSync(join(v.dir, ".greenware/errors.jsonl"), "utf8")).not.toContain(secret);
    // One an earlier Greenware saved as it was.
    edit(v, "verification.json", (r) => { r.stopped.error = `401 for key ${secret}`; });
    expect(confirmedLines(v.f, v.play).join("\n")).not.toContain(secret);
  }, 60_000);

  test("a saved play whose firstStepSent is in its old text form still loads", async () => {
    const v = await verified({ checks: reached });
    savePlay(v.f, { ...v.play, firstStepSent: "Find wins: the query can't be read" as never });
    expect(loadPlay(v.f, v.ref).firstStepSent).toBeUndefined();
  }, 60_000);

  test("the popup's reason names every unconfirmed check before a holdout's long evidence, inside its 600 characters", async () => {
    const v = await verified({ ranked: true, checks: [{ kind: "holdout", status: "unverified", evidence: "long ".repeat(200) }, { tool: NODE_TEST }, { cite: true }] });
    expect(v.errors).toBe("");
    const why = acceptanceWhy(gateBCoverage(v.f, v.play)).join("; ").slice(0, 600);
    expect(why).toContain("A2 is confirmed only by a step test on made-up inputs");
    expect(why.indexOf("A2 is")).toBeLessThan(why.indexOf("long long"));
  }, 60_000);
});

describe("a real record whose first step failed was not tested (ORCHID-782)", () => {
  test("the engine counts none, and records the step and its error, cited or not", async () => {
    for (const citeRuns of [true, false]) {
      const v = await verified({ first: FAILS, citeRuns, checks: [{ status: "unverified" }] });
      expect(v.errors).toBe("");
      expect(v.report.realRecordsTested).toBe(0);
      expect(v.report.stopped).toMatchObject({ step: "Find wins", rows: 3, of: 3, first: true });
      expect(v.report.stopped).toMatchObject({ errorKind: "ValueError" });
      expect(wholeErrors(v.f, v.play)[0]).toContain("the query can't be read");
    }
  }, 60_000);

  test("rows that got a step done are tested, and their count stands", async () => {
    const v = await verified({ checks: [{ cite: true }] });
    expect(v.report.realRecordsTested).toBe(3);
    expect(v.report.stopped).toBeUndefined();
  }, 60_000);

  test("where most rows failed is named, a failure counts once and for good, and it is the first step only when none got past it", () => {
    const at = (step: string, first: boolean, runId?: string) => ({ step, first, ...(runId ? { errorKind: "KeyError", runId } : {}) });
    const end = (rowId: string, stop: ReturnType<typeof at> | null, supply: "real" | "file" | "copied" | "other" = "real") => ({ rowId, supply, stop });
    expect(whereStopped([end("r1", at("Rank", false)), end("r2", at("Find wins", true, "x")), end("r3", at("Rank", false, "y")), end("r4", null)], 3)).toEqual({ step: "Rank", rows: 2, of: 4, first: false, failed: 3, errorKind: "KeyError", runId: "y" });
    expect(whereStopped([end("r1", at("Find wins", true)), end("r2", null)], 1)).toEqual({ step: "Find wins", rows: 1, of: 2, first: false });
    expect(whereStopped([end("r1", at("Find wins", true))], 0)).toMatchObject({ first: true });
    // A later run of the same record that passed doesn't take the failure back.
    expect(whereStopped([end("r1", at("Rank", false)), end("r1", null)], 1)).toEqual({ step: "Rank", rows: 1, of: 1, first: false });
    // Rows that aren't real records are never called that, and never hidden behind them.
    expect(whereStopped([end("r1", null), end("m1", at("Rank", false), "other")], 1)).toEqual({ step: "Rank", rows: 1, of: 1, first: false, kind: "other" });
    expect(whereStopped([end("r1", at("Rank", false)), end("m1", at("Rank", false), "file"), end("m2", null, "other")], 1)).toEqual({ step: "Rank", rows: 1, of: 1, first: false, others: { rows: 1, of: 2 } });
    expect(whereStopped([end("r1", at("", false))], 1)).toMatchObject({ step: "", rows: 1 });
    expect(whereStopped([end("r1", null)], 1)).toBeUndefined();
  });

  /** A run that failed at the step with this id, or, with `done`, one that finished: the steps it completed, skipped and failed. */
  const fails = (rowId: string, id: string, at?: number, over: { step?: string; first?: boolean; supply?: "real" | "file" } = {}) => ({ rowId, supply: over.supply ?? "real" as const, ...endOf({ status: "failed", nodes: [...(over.first ? [] : [{ nodeId: "start", status: "completed" }]), { nodeId: id, nodeName: over.step ?? id, status: "failed" }] }, new Set(), at) });
  const ends = (rowId: string, at: number | undefined, steps: Record<string, string>, supply: "real" | "file" = "real", more: object = {}) => ({ rowId, supply, ...endOf({ status: "completed", nodes: Object.entries(steps).map(([nodeId, status]) => ({ nodeId, nodeName: nodeId, status, ...more })) }, new Set(), at) });
  const ok = { Rank: "completed" };

  test("a record passed later only when a finished run after its last failure completed the step, and a step with one that never did is named first", () => {
    expect(whereStopped([ends("r1", 2, ok), fails("r1", "Rank", 1)], 1)).toEqual({ step: "Rank", rows: 1, of: 1, first: false, passedLater: 1 });
    // It failed again, the pass came first, at the same time or at a time nobody knows, or real Clay would have failed it.
    for (const runs of [
      [fails("r1", "Rank", 1), ends("r1", 2, ok), fails("r1", "Rank", 3)],
      [fails("r1", "Rank", 1), ends("r1", 2, ok), ends("r1", 3, { Rank: "failed" })],
      [fails("r1", "Rank", 2), ends("r1", 1, ok)],
      [fails("r1", "Rank", 2), ends("r1", 2, ok)],
      [fails("r1", "Rank"), ends("r1", 2, ok)],
      [fails("r1", "Rank", 1), ends("r1", undefined, ok)],
      [fails("r1", "Rank", 1), ends("r1", 2, ok, "real", { clayWouldFail: "x" })],
      [fails("r1", "Rank", 1), ends("r1", 2, {})],
    ]) expect(whereStopped(runs, 1)).toEqual({ step: "Rank", rows: 1, of: 1, first: false });
    // "Rank" stopped more of them, and every one got past it since.
    expect(whereStopped([fails("r1", "Rank", 1), fails("r2", "Rank", 1), ends("r1", 2, ok), ends("r2", 2, ok), fails("r3", "Send", 1)], 3)).toEqual({ step: "Send", rows: 1, of: 3, first: false, failed: 3, morePassedLater: 2 });
    expect(whereStopped([fails("r1", "Rank", 1), fails("m1", "Rank", 1, { supply: "file" }), ends("m1", 2, ok, "file")], 1)).toMatchObject({ others: { rows: 1, of: 1, passedLater: 1 } });
  });

  test("a step is known by its id: another one of the same name, or another step the record failed at, stands for nothing", () => {
    const skipped = { step: "Rank", rows: 1, of: 1, first: false, notReached: 1 };
    expect(whereStopped([fails("r1", "Rank", 1), ends("r1", 2, { Rank: "skipped", Dropped: "completed" })], 1)).toEqual(skipped);
    expect(whereStopped([fails("r1", "Rank", 1), ends("r1", 2, { Dropped: "completed" })], 1)).toEqual(skipped);
    // One later run got there, another didn't.
    expect(whereStopped([fails("r1", "Rank", 1), ends("r1", 2, ok), ends("r1", 3, { Rank: "skipped" })], 1)).toMatchObject({ passedLater: 1 });
    expect(whereStopped([fails("r1", "n1", 1, { step: "Rank" }), ends("r1", 2, { n1: "skipped", n2: "completed" })], 1)).toEqual(skipped);
    expect(whereStopped([fails("r1", "n1", 1, { step: "Rank" }), ends("r1", 2, { n1: "completed" }), fails("r2", "n2", 1, { step: "Rank" })], 2)).toEqual({ step: "Rank", rows: 1, of: 2, first: false, failed: 2, morePassedLater: 1 });
    // It failed at "Rank", then at "Send", and only "Rank" completed since: "Send" is what is open.
    expect(whereStopped([fails("r1", "Rank", 1), fails("r1", "Send", 2), ends("r1", 3, { Rank: "completed", Send: "skipped" })], 1)).toEqual({ ...skipped, step: "Send" });
    expect(whereStopped([fails("r1", "Rank", 1), fails("r1", "Send", 2), ends("r1", 3, { Rank: "completed", Send: "completed" })], 1)).toMatchObject({ rows: 1, passedLater: 1 });
  });

  test("the draft goes back to Build for its first step unless a record completed that step since", () => {
    const first = fails("r1", "Find wins", 1, { first: true });
    expect(whereStopped([first, ends("r1", 2, { "Find wins": "completed" })], 0)).toMatchObject({ first: false, passedLater: 1 });
    expect(whereStopped([first, ends("r1", 2, { "Find wins": "skipped" })], 0)).toMatchObject({ first: true, notReached: 1 });
    // A record that ever got past it is no reason, whichever failure is named.
    expect(whereStopped([first, fails("r1", "Rank", 2)], 0)).toMatchObject({ step: "Rank", first: false });
  });
});

test("a pass on a step where simulated Clay assumed something carries the line, and isn't counted on real records (ORCHID-782)", async () => {
  const v = await verified({ first: ASSUMES, checks: [{ cite: true }, { tool: "gw clay workflows graph get", status: "unverified" }] });
  expect(v.errors).toBe("");
  expect(v.report.verdicts[0]!.assumptions).toEqual(["ASSUMED: a blank Id is kept by NOT IN (SELECT …)"]);
  const c = confirmedChecks(v.f, v.play)!;
  expect(c.by).toMatchObject({ records: [], assumed: ["A1"] });
  expect(confirmedLine(c)).toBe("Nothing was confirmed on real records: 0 of 3 checks, though 3 real records were tested.");
  const text = gateReviewLines(v.f, { ...v.play, stage: "gate_b", status: "gate" }, "B").map((l) => l.text).join("\n");
  expect(text).toContain("simulated Clay assumed: ASSUMED: a blank Id is kept");
  expect(text).toContain("PASSED (rests on something simulated Clay assumed, so not counted as confirmed on real records)");
}, 60_000);

test("a pass on events Greenware made is never said to be on real records, whatever simulated Clay assumed there (ORCHID-782)", async () => {
  const v = await verified({ made: true, checks: [{ cite: true }, { cite: true }, { cite: true }] });
  edit(v, "verification.json", (r) => { r.verdicts[0].assumptions = ["ASSUMED: x"]; });
  expect(confirmedChecks(v.f, v.play)!.by).toMatchObject({ assumed: [], made_events: ["A1", "A2", "A3"] });
}, 60_000);

const scripted = new ScriptedRunner("lookalikes");
type Edit = (ctx: StageContext) => void;
const editing = (over: Partial<Record<string, Edit>>, seen: string[] = []): Runner => ({ name: "editing", runStage: async (ctx) => {
  seen.push(ctx.stage);
  const built = await scripted.runStage(ctx);
  over[ctx.stage]?.(ctx);
  return built;
} });
const edit = (ctx: { dir: string }, file: string, change: (x: any) => void) => {
  const p = join(ctx.dir, file);
  const x = JSON.parse(readFileSync(p, "utf8"));
  change(x);
  writeFileSync(p, JSON.stringify(x));
};

async function pastGateA(edits: Partial<Record<string, Edit>> = {}) {
  const t = tempFactory();
  temps.push(t);
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "la-01" });
  const runner = editing(edits);
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Exercise the twin with the available holdout data" });
  return { f: t.f, ref };
}

/** Verify confirms nothing: every verdict unverified, on no run. */
const nothing = (ctx: { dir: string }) => edit(ctx, "verification.json", (v) => {
  v.runs = [];
  v.verdicts = v.verdicts.map((x: { id: string }) => ({ id: x.id, status: "unverified", evidence: "the first step failed" }));
});
const NOTHING = "Nothing was confirmed on real records: 0 of 4 checks, and no real record was tested.";

describe("Gate B opens with what was confirmed (ORCHID-782)", () => {
  test("nothing on real records: the same line first in the status, the review, gw show --json, next, the maestro, the confirm step and the README", async () => {
    const { f, ref } = await pastGateA();
    let play = await advance(f, ref, { runner: editing({ verify: nothing }), maxSteps: 30 });
    expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(play.statusMessage).toStartWith(`Gate B: ${NOTHING} · `);
    const lines = confirmedLines(f, play);
    expect(lines[0]).toBe(NOTHING);
    expect(lines.at(-1)).toStartWith("Publishing turns on ");
    // The verdict's first line; what publishing turns on stands with the other go-live edits.
    expect(verdict(f, play)[0]).toMatchObject({ text: NOTHING, tone: "warn" });
    expect(gateBReport(f, play).confirmed).toMatchObject({ total: 4, by: { unverified: ["A1", "A2", "A3", "A4"] } });
    expect(showJson(f, play).statusMessage).toContain(NOTHING);
    expect(nextStep(f, play).reason).toContain(`tell the user this before anything else, word for word: "${NOTHING}"`);
    expect(maestroMessage(f, play, 0)!.text).toContain(NOTHING);
    expect(landedText(play, nextStep(f, play), { width: 60 }).join(" ").replace(/\x1b\[\d+m/g, "").replace(/\s+/g, " ")).toContain(`acme/la-01 is at Gate B: ${NOTHING}`);
    expect(detailLines(f, play, "Review").map((l) => l.text.replace(/^[ !]*/, ""))).toContain(NOTHING);

    // A person upgrading with the play already here: the old message says nothing of it, and every view still does.
    const before = "Gate B: approve publishing wf_1 at snapshot snap_1 · 4 assertions unverified";
    play = savePlay(f, { ...play, statusMessage: before });
    expect(playNow(f, play).statusMessage).toStartWith(`Gate B: ${NOTHING} · `);
    expect(playNow(f, play).statusMessage).toEndWith(before.slice("Gate B: ".length));
    expect(playLine(playNow(f, play))).toContain(NOTHING);
    expect(maestroMessage(f, play, 0)!.text).toContain(NOTHING);
    expect(showJson(f, play).statusMessage).toContain(NOTHING);

    decideShown(f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
    play = await advance(f, ref, { runner: scripted, maxSteps: 30 });
    expect(play.status).toBe("done");
    const readme = readFileSync(join(playDir(f, ref), "deliverables", "README.md"), "utf8");
    expect(readme).toContain(`## What was confirmed\n\n**${NOTHING}**`);
    expect(readme).not.toContain("Publishing turns on");
  }, 90_000);

  test("some on real records: every count out of the total, in one line", async () => {
    const { f, ref } = await pastGateA();
    const play = await advance(f, ref, { runner: scripted, maxSteps: 30 });
    const c = confirmedChecks(f, play)!;
    expect(play.statusMessage).toStartWith(`Gate B: ${confirmedLine(c)} · `);
    expect(confirmedLine({ total: 10, realRecords: 3, runsUnread: 0, by: { records: ["A1", "A2", "A3"], assumed: [], file: [], copied: [], made_events: [], graph: [], step_test: ["A4", "A5", "A6", "A7"], unread: [], failed: [], unverified: ["A8", "A9", "A10"] } }))
      .toBe("3 of 10 checks were confirmed on real records, 4 by step tests on made-up inputs, 3 not confirmed.");
  }, 60_000);

  test("a play whose only confirmations are step tests needs --accept-unverified, and says why", async () => {
    const { f, ref } = await pastGateA();
    let play = await advance(f, ref, { runner: scripted, maxSteps: 30 });
    expect(play.stage).toBe("gate_b");
    expect(nextStep(f, { ...play, verifiedReportHash: undefined }).command).toContain("gw reject");
    // The holdout passes too, so nothing but the step tests asks for a reason.
    edit({ dir: playDir(f, ref) }, "verification.json", (v) => { v.verdicts = v.verdicts.map((x: { id: string }) => ({ id: x.id, status: "step_tested", evidence: "nodes test" })); });
    edit({ dir: playDir(f, ref) }, "contract.json", (c) => { for (const a of c.assertions) if (a.kind === "holdout") Object.assign(a, { kind: "deterministic" }); });
    play = loadPlay(f, ref);
    expect(gateBCoverage(f, play)).toMatchObject({ unverifiedIds: [], weak: { step_test: ["A1", "A2", "A3", "A4"] }, requiresAcceptance: true });
    const text = gateReviewLines(f, play, "B").map((l) => l.text).join("\n");
    expect(text).toContain("Of the 4 checks: 4 by step tests on made-up inputs.");
    expect(text).toContain("STEP-TESTED (one step alone, on made-up inputs, not on real records)");
    expect(text).toContain('confirmed only by step tests on made-up inputs: --accept-unverified "Accepted without confirmation on real records: A1, A2, A3, A4"');
    // A check that rests on something simulated Clay assumed doesn't switch the reason off.
    edit({ dir: playDir(f, ref) }, "verification.json", (v) => { Object.assign(v.verdicts[0], { status: "passed", confirmedBy: "records", assumptions: ["ASSUMED: x"] }); });
    expect(gateBCoverage(f, play)).toMatchObject({ weak: { step_test: ["A2", "A3", "A4"] }, requiresAcceptance: true });
  }, 60_000);

  test("a report from an older Greenware is counted from its files, and what it doesn't say is never read as confirmed", async () => {
    const v = await verified({ checks: [{ tool: "gw clay workflows graph get" }, { tool: "gw clay workflows code test" }, { tool: NODE_TEST, cite: true }, { cite: true }] });
    // Nothing of what the engine writes now.
    edit(v, "verification.json", (r) => { for (const x of r.verdicts) for (const k of ["confirmedBy", "assumptions"]) delete x[k]; delete r.suppliersRead; });
    // A step test may cite a row somebody typed, as a webhook play's does; and nobody read simulated Clay's assumptions.
    expect(confirmedChecks(v.f, v.play)!.by).toMatchObject({ graph: ["A1"], step_test: ["A2", "A3"], records: [], unread: ["A4"] });
    expect(gateBCoverage(v.f, v.play)).toMatchObject({ weak: { step_test: ["A2", "A3"], unread: ["A4"] }, requiresAcceptance: true });
    expect(gateReviewLines(v.f, { ...v.play, stage: "gate_b", status: "gate" }, "B").map((l) => l.text).join("\n")).toContain("What A4 rests on: an older Greenware didn't keep it. To have it checked again before you publish, reject Gate B with --to verify");
    // On live Clay nothing is assumed, so its rows are records, and the line says nobody checked who supplied them.
    v.f.config.clay = "live";
    expect(confirmedLine(confirmedChecks(v.f, v.play)!)).toMatch(/^1 of 4 checks was confirmed on real records, .*; an older Greenware counted those records without checking who supplied them\.$/);
    edit(v, "verification.json", (r) => { r.suppliersRead = true; });
    expect(confirmedLine(confirmedChecks(v.f, v.play)!)).not.toContain("older Greenware");
  }, 60_000);
});

describe("a first step no real record got past goes back to Build once (ORCHID-782)", () => {
  const REASON = "The search is right for the client's workspace; simulated Clay can't run it";
  /** Verify runs three real rows, and finds that it can confirm nothing. */
  const verifyOnRealRows = (f: TempFactory["f"], ref: PlayRef) => {
    const dir = playDir(f, ref);
    const gw = (...args: string[]) => {
      const r = clayx(args, { factory: f, client: loadClient(f, "acme"), play: ref, mode: "twin", stage: "verify" });
      if (r.exitCode !== 0) throw new Error(`${args.join(" ")}: ${r.stderr}`);
      return r.json as any;
    };
    const { workflowId, snapshotId } = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8"));
    if (!gw("workflows", "test-data", "list", workflowId).data.length) gw("workflows", "test-data", "seed", workflowId);
    const rows = gw("workflows", "test-data", "list", workflowId).data.filter((r: { origin: string }) => isRealOrigin(r.origin)).map((r: { id: string }) => r.id).slice(0, 3);
    const run = (ids: string[]) => gw("workflows", "test-data", "run", workflowId, "--rows", ids.join(",")).runs.map((r: { rowId: string; workflowRunId: string }) => ({ rowId: r.rowId, runId: r.workflowRunId }));
    const runs = rows.flatMap((id: string) => run([id])); // a run that failed at once cost nothing, so only one row may start at a time
    writeFileSync(join(dir, "verification.json"), JSON.stringify({ snapshotId, realRecordsTested: 3, runs, verdicts: ["A1", "A2", "A3", "A4"].map((id) => ({ id, status: "unverified", evidence: "the first step failed" })) }));
    writeFileSync(join(dir, "verification.md"), ["Summary", "Assertions", "Real records tested", "Cost observed", "Fix list"].map((h) => `## ${h}\n\nnone\n`).join("\n"));
    return { ok: true };
  };
  /** Build makes a draft whose first step fails on every record; from its second round, `again` is what Build does. */
  const broken = async (again: Edit, maxBuildLoops = 3) => {
    const { f, ref } = await pastGateA();
    f.config.maxBuildLoops = maxBuildLoops;
    const dir = playDir(f, ref);
    const seen: string[] = [];
    const lists: string[] = [];
    const prompts: string[] = [];
    const runner: Runner = { name: "broken", runStage: async (ctx) => {
      seen.push(ctx.stage);
      const round = seen.filter((s) => s === "build").length;
      if (ctx.stage === "build" && round > 1) {
        lists.push(...readdirSync(join(dir, "feedback")).filter((x) => x.startsWith("verify-")).map((x) => readFileSync(join(dir, "feedback", x), "utf8")));
        prompts.push(renderStagePrompt(f, loadPlay(f, ref), "build", []));
        again(ctx);
        return { ok: true };
      }
      if (ctx.stage === "verify") return verifyOnRealRows(f, ref);
      const built = await scripted.runStage(ctx);
      if (ctx.stage === "build") {
        const { workflowId, nodes } = JSON.parse(readFileSync(join(dir, "build.json"), "utf8")) as { workflowId: string; nodes: { id: string; name: string }[] };
        const step = nodes.find((n) => n.name === "Find similar companies")!.id;
        const tools = [{ toolType: "clay_action", actionKey: "salesforce-lookup-via-soql", actionPackageId: "d0c0a70d-7c1e-40de-b214-9d8d82672770", inputMappingConfig: { soql_query: { type: "static", value: "SELECT Id FROM" } } }];
        for (const args of [["update", workflowId, step, "--input", JSON.stringify({ tools })], ["get", workflowId, step]]) {
          expect(clayx(["workflows", "nodes", ...args], { factory: f, client: loadClient(f, "acme"), play: ref, mode: "twin", stage: "build" }).exitCode).toBe(0);
        }
      }
      return built;
    } };
    const play = await advance(f, ref, { runner, maxSteps: 40 });
    return { f, dir, play, seen, lists, prompts };
  };
  const builds = (seen: string[]) => seen.filter((s) => s === "build").length;

  test("Build gets the step and its error, may say the step is right, and the second time Gate B says both", async () => {
    const { f, dir, play, seen, lists, prompts } = await broken((ctx) => edit(ctx, "build.json", (b) => { b.retestOnly = REASON; }));
    expect(play).toMatchObject({ stage: "gate_b", status: "gate", buildLoops: 1 });
    expect(builds(seen)).toBe(2);
    expect(lists).toHaveLength(1);
    expect(lists[0]).toContain('"Find similar companies", the first step, failed on every one of the 3 real records Verify ran');
    expect(lists[0]).toMatch(/\(gw clay workflows runs get \S+ --nodes has the whole error\)/);
    expect(prompts[0]).toMatch(/## The errors, word for word\n[\s\S]*\n> run \S+, step "Find similar companies": \S/);
    expect(lists[0]).toContain('set "retestOnly" in build.json');
    const lines = confirmedLines(f, play).join("\n");
    expect(lines).toContain(NOTHING);
    expect(lines).toMatch(/It stopped at "Find similar companies", the first step: all 3 real records that were run failed there \(.+\)\. Build was sent this failure once and changed nothing: The search is right/);
    // Only of this plan and this error, in Build's answer to it: a later build.json answers something else.
    edit({ dir }, "build.json", (b) => { b.retestOnly = "Only new rows were asked for"; });
    expect(confirmedLines(f, play).join("\n")).toContain("changed nothing: The search is right");
    const sent = play.firstStepSent!;
    expect(sent.plan).toBe(planHash(f, play));
    // Without an answer of Build's, the line never says the step still fails when a later run didn't reach it.
    const unanswered = { ...play, firstStepSent: { ...sent, answer: undefined } };
    expect(confirmedLines(f, unanswered).join("\n")).toContain("Build was sent this failure once, and the step still fails.");
    edit({ dir }, "verification.json", (v) => { (v.stopped as Record<string, unknown>).notReached = 3; });
    const skipped = confirmedLines(f, unanswered).join("\n");
    expect(skipped).toContain('In a later run they didn\'t reach "Find similar companies". Build was sent this failure once, and no record has got through it since.');
    expect(skipped).not.toContain("still fails");
    for (const other of [{ ...sent, plan: "another" }, { ...sent, errorKind: "KeyError" }, { ...sent, step: "another" }]) {
      expect(confirmedLines(f, { ...play, firstStepSent: other }).join("\n")).not.toContain("Build was sent");
    }
  }, 90_000);

  test("a Build that changes nothing and gives no reason fails, told how to say so", async () => {
    const { play } = await broken(() => {});
    expect(play).toMatchObject({ stage: "build", status: "manual" });
    expect(play.attempts.at(-1)!.errors.join()).toContain('if the step is right as it is, set "retestOnly" in build.json to why');
  }, 90_000);

  test("with no build loop left the play goes on, and Gate B says what stopped it", async () => {
    const { f, play, seen } = await broken(() => {}, 0);
    expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(builds(seen)).toBe(1);
    expect(confirmedLines(f, play).join("\n")).toContain('It stopped at "Find similar companies"');
  }, 90_000);
});
