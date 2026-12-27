import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { playLine, showJson } from "../src/cli/views.ts";
import { landedText } from "../src/cli/decide.ts";
import { confirmedChecks, confirmedLine, confirmedLines, planHash, playNow } from "../src/core/confirmed.ts";
import { isRealOrigin } from "../src/core/coverage.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { acceptanceIds, acceptanceWhy, decideGate, gateBCoverage } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { nextStep } from "../src/core/next.ts";
import { saveMadeEvents } from "../src/core/made-guard.ts";
import { createPlay, loadPlay, playDir, type PlayRef, refString, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateBReport, gateReviewLines, gateSummary } from "../src/core/review.ts";
import type { Verification } from "../src/core/schemas.ts";
import { stepTestRefusal } from "../src/core/trigger-plan.ts";
import { confirmGuide, verifyRunEvidence, whereStopped } from "../src/core/verify-evidence.ts";
import { maestroMessage } from "../src/herdr/maestro.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { detailLines } from "../src/tui/model.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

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

/**
 * A play at the end of Verify on a weekly audience trigger → "Find wins" → "Rank", its real rows run through the draft,
 * and one verdict for each of `checks`. `ranked` is whether Verify tested "Rank" alone. `made`: "Rank" fails the real rows
 * and passes three events Greenware made, and a check that cites rows cites all six. `then` runs before the engine reads it.
 */
async function verified(o: { first?: string; ranked?: boolean; checks: Check[]; citeRuns?: boolean; made?: boolean; then?: (dir: string) => void }) {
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
  const trigger = run<{ resourceId: string }>("build", "workflows", "triggers", "create", wf, "--input", JSON.stringify({ triggerType: "audience_scheduled" })).resourceId;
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
  // One at a time: a run that failed at once cost nothing, so it measures nothing for a bigger call.
  const runs = real.flatMap((row) =>
    run<{ runs: { rowId: string; workflowRunId: string }[] }>("verify", "workflows", "test-data", "run", wf, "--trigger", trigger, "--rows", row).runs.map((r) => ({ runId: r.workflowRunId, rowId: r.rowId })));
  const made: string[] = [];
  if (o.made) {
    const before = new Set(run<{ data: { id: string }[] }>("verify", "workflows", "test-data", "list", wf, "--trigger", trigger).data.map((r) => r.id));
    run("verify", "workflows", "test-data", "add", wf, "--trigger", trigger, "--rows", JSON.stringify([1, 2, 3].map((n) => ({ label: `made ${n}`, inputs: { made: `yes ${n}` } }))));
    made.push(...run<{ data: { id: string }[] }>("verify", "workflows", "test-data", "list", wf, "--trigger", trigger).data.map((r) => r.id).filter((id) => !before.has(id)));
    expect(made).toHaveLength(3);
    saveMadeEvents(f, ref, { at: new Date().toISOString(), workflowId: wf, source: "records", key: "k", events: made.map((rowId) => ({ triggerId: trigger, branch: "b", recordId: 1, label: "made", digest: "d", rowId })), earlier: [] });
    for (const row of made) runs.push(...run<{ runs: { rowId: string; workflowRunId: string }[] }>("verify", "workflows", "test-data", "run", wf, "--trigger", trigger, "--rows", row).runs.map((r) => ({ runId: r.workflowRunId, rowId: r.rowId })));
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
  o.then?.(dir);
  const errors = (await verifyRunEvidence(f, play)).join("\n");
  const report = JSON.parse(readFileSync(join(dir, "verification.json"), "utf8")) as Verification;
  return { f, ref, play, dir, errors, report };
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
    expect(coverage).toMatchObject({ stepTestedIds: ["A1", "A2", "A3", "A4", "A5"], unverifiedIds: ["A6"], requiresAcceptance: true });
    expect(acceptanceWhy(coverage).join("; ")).toBe("1/7 assertions unverified (A6); A1, A2, A3, A4, A5 are confirmed only by step tests on made-up inputs");
    // One reason covers all of them, named at Gate B, and the command already asks for it.
    expect(acceptanceIds(coverage)).toEqual(["A6", "A1", "A2", "A3", "A4", "A5"]);
    const text = gateReviewLines(v.f, { ...v.play, stage: "gate_b", status: "gate" }, "B").map((l) => l.text).join("\n");
    expect(text).toContain('A1, A2, A3, A4, A5 are confirmed only by step tests on made-up inputs: publishing needs --accept-unverified "<reason>"');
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
    expect(confirmedLines(v.f, v.play).join("\n")).toMatch(/^Nothing was confirmed on real records: 0 of 3 checks, though 3 real records were tested\.\nOf the 3 checks: 3 on events Greenware made\.\nIt stopped at "Rank": all 3 real records that were run failed there \(.*no owner/);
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
    expect(gateBCoverage(v.f, v.play)).toMatchObject({ unreadIds: ["A1", "A2", "A3"], requiresAcceptance: true });
    expect(gateReviewLines(v.f, { ...v.play, stage: "gate_b", status: "gate" }, "B").map((l) => l.text).join("\n")).toMatch(/Greenware couldn't read the steps of run \S+, so it can't say what simulated Clay assumed in them/);
  }, 60_000);
});

describe("a real record whose first step failed was not tested (ORCHID-782)", () => {
  test("the engine counts none, and records the step and its error, cited or not", async () => {
    for (const citeRuns of [true, false]) {
      const v = await verified({ first: FAILS, citeRuns, checks: [{ status: "unverified" }] });
      expect(v.errors).toBe("");
      expect(v.report.realRecordsTested).toBe(0);
      expect(v.report.stopped).toMatchObject({ step: "Find wins", rows: 3, of: 3, first: true });
      expect(v.report.stopped!.error).toContain("the query can't be read");
    }
  }, 60_000);

  test("rows that got a step done are tested, and their count stands", async () => {
    const v = await verified({ checks: [{ cite: true }] });
    expect(v.report.realRecordsTested).toBe(3);
    expect(v.report.stopped).toBeUndefined();
  }, 60_000);

  test("where most rows failed is named, and it is the first step only when none got past it", () => {
    const at = (step: string, first: boolean, error?: string) => ({ step, first, ...(error ? { error } : {}) });
    expect(whereStopped(new Map([["r1", at("Rank", false)], ["r2", at("Find wins", true, "x")], ["r3", at("Rank", false, "y")]]), 4, 3)).toEqual({ step: "Rank", rows: 2, of: 4, first: false, error: "y" });
    expect(whereStopped(new Map([["r1", at("Find wins", true)]]), 2, 1)).toMatchObject({ first: false });
    expect(whereStopped(new Map(), 3, 3)).toBeUndefined();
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
    expect(gateReviewLines(f, play, "B").map((l) => l.text).slice(0, lines.length)).toEqual(lines);
    expect(gateSummary(f, play, "B")).toStartWith(NOTHING.slice(0, -1));
    expect(gateBReport(f, play).confirmed).toMatchObject({ total: 4, by: { unverified: ["A1", "A2", "A3", "A4"] } });
    expect(showJson(f, play).statusMessage).toContain(NOTHING);
    expect(nextStep(f, play).reason).toContain(`tell the user this before anything else, word for word: "${NOTHING}"`);
    expect(maestroMessage(f, play, 0)!.text).toContain(NOTHING);
    expect(landedText(play, nextStep(f, play), { width: 60 }).join(" ").replace(/\x1b\[\d+m/g, "").replace(/\s+/g, " ")).toContain(`acme/la-01 is at Gate B: ${NOTHING}`);
    expect(detailLines(f, play, "Review").map((l) => l.text)).toContain(NOTHING);

    // A person upgrading with the play already here: the old message says nothing of it, and every view still does.
    const before = "Gate B: approve publishing wf_1 at snapshot snap_1 · 4 assertions unverified";
    play = savePlay(f, { ...play, statusMessage: before });
    expect(playNow(f, play).statusMessage).toStartWith(`Gate B: ${NOTHING} · `);
    expect(playNow(f, play).statusMessage).toEndWith(before.slice("Gate B: ".length));
    expect(playLine(playNow(f, play))).toContain(NOTHING);
    expect(maestroMessage(f, play, 0)!.text).toContain(NOTHING);
    expect(showJson(f, play).statusMessage).toContain(NOTHING);

    decideGate(f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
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
    expect(play.statusMessage).toStartWith(`Gate B: ${confirmedLine(c)} · approve publishing`);
    expect(confirmedLine({ total: 10, realRecords: 3, by: { records: ["A1", "A2", "A3"], assumed: [], made_events: [], graph: [], step_test: ["A4", "A5", "A6", "A7"], unread: [], failed: [], unverified: ["A8", "A9", "A10"] } }))
      .toBe("3 of 10 checks were confirmed on real records, 4 by step tests on made-up inputs, 3 not confirmed.");
  }, 60_000);

  test("a play whose only confirmations are step tests needs --accept-unverified, and says why", async () => {
    const { f, ref } = await pastGateA();
    let play = await advance(f, ref, { runner: scripted, maxSteps: 30 });
    expect(play.stage).toBe("gate_b");
    // The holdout passes too, so nothing but the step tests asks for a reason.
    edit({ dir: playDir(f, ref) }, "verification.json", (v) => { v.verdicts = v.verdicts.map((x: { id: string }) => ({ id: x.id, status: "step_tested", evidence: "nodes test" })); });
    edit({ dir: playDir(f, ref) }, "contract.json", (c) => { for (const a of c.assertions) if (a.kind === "holdout") Object.assign(a, { kind: "deterministic" }); });
    play = loadPlay(f, ref);
    expect(gateBCoverage(f, play)).toMatchObject({ unverifiedIds: [], stepTestedIds: ["A1", "A2", "A3", "A4"], requiresAcceptance: true });
    const text = gateReviewLines(f, play, "B").map((l) => l.text).join("\n");
    expect(text).toContain("Of the 4 checks: 4 by step tests on made-up inputs.");
    expect(text).toContain("STEP-TESTED (that step alone, on made-up inputs, not on real records)");
    expect(text).toContain('confirmed only by step tests on made-up inputs: publishing needs --accept-unverified "<reason>"');
    expect(nextStep(f, { ...play, verifiedReportHash: undefined }).command).toContain("gw reject");
    // A check that rests on something simulated Clay assumed doesn't switch the reason off.
    edit({ dir: playDir(f, ref) }, "verification.json", (v) => { Object.assign(v.verdicts[0], { status: "passed", confirmedBy: "records", assumptions: ["ASSUMED: x"] }); });
    expect(gateBCoverage(f, play)).toMatchObject({ stepTestedIds: ["A2", "A3", "A4"], requiresAcceptance: true });
  }, 60_000);

  test("a report from an older Greenware is counted from its files, and what it doesn't say is never read as confirmed", async () => {
    const v = await verified({ checks: [{ tool: "gw clay workflows graph get" }, { tool: "gw clay workflows code test" }, { tool: NODE_TEST, cite: true }, { cite: true }] });
    // Nothing of what the engine writes now.
    edit(v, "verification.json", (r) => { for (const x of r.verdicts) for (const k of ["confirmedBy", "assumptions"]) delete x[k]; delete r.suppliersRead; });
    // A step test may cite a row somebody typed, as a webhook play's does; and nobody read simulated Clay's assumptions.
    expect(confirmedChecks(v.f, v.play)!.by).toMatchObject({ graph: ["A1"], step_test: ["A2", "A3"], records: [], unread: ["A4"] });
    expect(gateBCoverage(v.f, v.play)).toMatchObject({ stepTestedIds: ["A2", "A3"], unreadIds: ["A4"], requiresAcceptance: true });
    expect(gateReviewLines(v.f, { ...v.play, stage: "gate_b", status: "gate" }, "B").map((l) => l.text).join("\n")).toContain("An older Greenware didn't keep what this check rests on. To have it checked again before you publish, reject Gate B with --to verify");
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
    const runner: Runner = { name: "broken", runStage: async (ctx) => {
      seen.push(ctx.stage);
      const round = seen.filter((s) => s === "build").length;
      if (ctx.stage === "build" && round > 1) {
        lists.push(...readdirSync(join(dir, "feedback")).filter((x) => x.startsWith("verify-")).map((x) => readFileSync(join(dir, "feedback", x), "utf8")));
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
    return { f, dir, play, seen, lists };
  };
  const builds = (seen: string[]) => seen.filter((s) => s === "build").length;

  test("Build gets the step and its error, may say the step is right, and the second time Gate B says both", async () => {
    const { f, dir, play, seen, lists } = await broken((ctx) => edit(ctx, "build.json", (b) => { b.retestOnly = REASON; }));
    expect(play).toMatchObject({ stage: "gate_b", status: "gate", buildLoops: 1 });
    expect(builds(seen)).toBe(2);
    expect(lists).toHaveLength(1);
    expect(lists[0]).toContain('"Find similar companies", the first step, failed on every one of the 3 real records Verify ran: ');
    expect(lists[0]).toContain('set "retestOnly" in build.json');
    const lines = confirmedLines(f, play).join("\n");
    expect(lines).toContain(NOTHING);
    expect(lines).toMatch(/It stopped at "Find similar companies", the first step: all 3 real records that were run failed there \(.+\)\. Build was sent this error once and changed nothing: The search is right/);
    // Only of this plan and this error, in Build's answer to it: a later build.json answers something else.
    edit({ dir }, "build.json", (b) => { b.retestOnly = "Only new rows were asked for"; });
    expect(confirmedLines(f, play).join("\n")).toContain("changed nothing: The search is right");
    const sent = play.firstStepSent!;
    expect(sent.plan).toBe(planHash(f, play));
    for (const other of [{ ...sent, plan: "another" }, { ...sent, error: "another" }, { ...sent, step: "another" }]) {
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
