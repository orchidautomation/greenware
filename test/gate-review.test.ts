import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gateCreditWarning } from "../src/core/checks.ts";
import { advance } from "../src/core/engine.ts";
import { openReview } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { ledgerPath } from "../src/core/ledger.ts";
import { nextStep } from "../src/core/next.ts";
import { gateWarnings } from "../src/core/gate-block.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { spentRecordPath } from "../src/core/spent-record.ts";
import { showJson } from "../src/cli/views.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { maestroMessage } from "../src/herdr/maestro.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideConfirmed as decideGate, decideShown, type TempFactory, tempFactory } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

/**
 * S4: gates show what is actually being approved. Regression tests for GREE-13 #14 and #19, GREE-14 #13,
 * #14 and #16, GREE-16 #19 and GREE-17 #9, #12, #13 and #16; each fails on main at b8803af+M1.
 */

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");

/** `gw show` wraps long lines to the terminal: its text with the wrapping undone. */
const flat = (s: string) => s.replace(/\n +/g, " ");

function gw(...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { env: { ...process.env, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

async function gateA() {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "gates" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  return ref;
}

async function gateB() {
  const ref = await gateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref).stage).toBe("gate_b");
  return ref;
}

function setSnapshotEstimate(ref: { client: string; id: string }, estimatedCredits: { data: number | null; action: number | null; hasFanOut: boolean }) {
  const p = join(playDir(t.f, ref), "snapshot.json");
  const { mac: _mac, ...snap } = JSON.parse(readFileSync(p, "utf8"));
  writeFileSync(p, JSON.stringify(signRecord(t.f.root, { ...snap, estimatedCredits })));
}

test("gw show prints the gate hash and --json reports the same one (ORCHID-427)", async () => {
  const ref = await gateA();
  const { hash } = openReview(t.f, ref, "A");
  expect(showJson(t.f, loadPlay(t.f, ref)).gate?.hash).toBe(hash);
  expect(flat(gw("show", "acme/gates").out)).toContain(`gate A hash ${hash}`);
});

test("before a run is measured, the board shows Clay's estimate with both kinds of credits, and marks fan-out as at least; Gate B still says not measured (GREE-13 #19, GREE-14 #14, GREE-16 #19, GREE-17 #12, ORCHID-740)", async () => {
  const ref = await gateB();
  const play = loadPlay(t.f, ref);
  const ledger = ledgerPath(t.f, "acme");
  const lines = readFileSync(ledger, "utf8").split("\n");
  writeFileSync(ledger, lines.filter((l) => !l.includes('"phase":"metered"')).join("\n"));
  rmSync(spentRecordPath(t.f, ref)); // the play's own copy still has what the runs cost
  setSnapshotEstimate(ref, { data: 7, action: 11, hasFanOut: false });
  expect(showJson(t.f, play).credits).toMatchObject({ measured: null, data: 7, action: 11, estimated: 18, atLeast: false });
  let text = flat(gw("show", "acme/gates").out);
  expect(text).toContain("Clay's estimate, which no test checked: ~18/run (7 data + 11 action)");
  expect(text).toContain("One scheduled pass: not known, because no whole test run of this draft has completed");
  expect(gateCreditWarning(t.f, play, "B")).toBeNull();

  setSnapshotEstimate(ref, { data: 7, action: 11, hasFanOut: true });
  expect(showJson(t.f, play).credits).toMatchObject({ estimated: 18, atLeast: true });
  text = flat(gw("show", "acme/gates").out);
  expect(text).toContain("at least ~18/run (7 data + 11 action; per-item floor, the graph fans out)");
  expect(text).not.toContain("refused");
  expect(gateCreditWarning(t.f, play, "B")).toBeNull();
}, 30_000);

test("Gate B and ops.md show what test runs measured: data and action credits, how many runs, and a month only at the draft's own pace (ORCHID-740, ORCHID-784)", async () => {
  const ref = await gateB();
  const play = loadPlay(t.f, ref);
  const m = showJson(t.f, play).credits.measured!;
  expect(m.data).toBeGreaterThan(0);
  // The same as on the screen, never the plan's runs times the average.
  expect([m.perMonth, showJson(t.f, play).credits.live!.month]).toEqual([null, { unknown: expect.stringContaining("Greenware can't tell whether the draft starts as often") }]);
  expect(m.runs).toBeGreaterThan(1);
  const line = `${m.perRun} credits (${m.data} data + ${m.action} action), the mean of ${m.runs} completed test runs`;
  const text = flat(gw("show", "acme/gates").out);
  expect(text).toContain(line);
  // Simulated Clay's draft has no schedule, so the plan's runs a month aren't known to be its own.
  expect(text).toContain("A month, once it is on: can't be told, because Greenware can't tell whether the draft starts as often, and for the same records, as the plan counted on");
  expect(text).not.toContain("credits a month at the plan's");

  // A cap a person set below what was measured is said at Gate B; it doesn't stop the play or ask for --accept-failed.
  const contract = join(playDir(t.f, ref), "contract.json");
  expect(gateCreditWarning(t.f, play, "B")).toBeNull();
  const saved = readFileSync(contract, "utf8");
  const c = JSON.parse(saved) as { assertions: Record<string, unknown>[] };
  c.assertions.push({ ...c.assertions[0], id: "A99", statement: "cost:1/run", goldRef: null });
  writeFileSync(contract, JSON.stringify(c));
  const limit = flat(gw("show", "acme/gates").out).match(/Over a cost limit a person set: A99: .*? a person set/)![0];
  expect(limit).toContain("credits a run, above the 1 a person set");
  expect(gateCreditWarning(t.f, play, "B")).toContain(limit);
  expect(showJson(t.f, play).gate!.creditWarning).toContain(limit);
  expect(gateCreditWarning(t.f, play, "B")).toContain("It doesn't stop the play");
  // Between the average of the tests and the most a run can cost: the review and the JSON say the same.
  const { average, most, atLeast } = showJson(t.f, play).credits.live!.run;
  expect([average, most > average, atLeast]).toEqual([m.perRun, true, []]);
  Object.assign(c.assertions.at(-1)!, { statement: `cost:${average}/run` });
  writeFileSync(contract, JSON.stringify(c));
  expect(showJson(t.f, play).gate!.creditWarning).toStartWith(`Warning: May go over a cost limit a person set: A99: about ${average} to ${most} credits a run. Only the lower figure is within the ${average} a person set. It doesn't stop the play`);
  // The other views give the average, and call it that.
  expect(flat(gw("show", "acme/gates", "--details").out)).toContain(`${m.perRun}/run, the average of the tests (${m.data} data + ${m.action} action, ${m.runs} runs)`);
  writeFileSync(contract, saved);

  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Pilot without a backtest", ackNoStandards: true });
  await advance(t.f, ref, { runner: scripted });
  expect(flat(readFileSync(join(playDir(t.f, ref), "ops.md"), "utf8"))).toContain(line);
}, 60_000);

test("Gate A shows the plan's cost and what approving creates (GREE-17 #12), and the review list is every bound artifact (GREE-13 #14)", async () => {
  const ref = await gateA();
  const play = loadPlay(t.f, ref);
  const json = showJson(t.f, play);
  expect(json.gate?.summary.join("\n")).toContain("A month, once it is on: about 1,300 credits a month and 40 a run, by the plan");
  expect(json.gate?.summary.join("\n")).toMatch(/creates, in the client's Clay workspace[\s\S]*\d+ fields?: \[GREENWARE\]/);
  for (const file of ["spec.md", "contract.json", "plan.md", "workflow.mmd", "prereqs.json", "requirements.json"]) {
    expect(json.gate?.review).toContain(file);
    expect(nextStep(t.f, play).review).toContain(file);
  }
  writeFileSync(join(playDir(t.f, ref), "golive.md"), "# Go-live edits\n- node Send: dry_run true → false\n");
  expect(nextStep(t.f, loadPlay(t.f, ref)).review).toContain("golive.md");
  const text = flat(gw("show", "acme/gates", "--details").out);
  expect(text).toContain("Approving Gate A creates");
  expect(text).toContain("up to 500 metered credits for all of this play's tests");
});

test("Gate B is rendered from verification.json, contract.json and audit.json, and prose that disagrees is flagged (GREE-14 #13)", async () => {
  const ref = await gateB();
  const dir = playDir(t.f, ref);
  const verification = JSON.parse(readFileSync(join(dir, "verification.json"), "utf8"));
  const first = verification.verdicts[0];
  const json = showJson(t.f, loadPlay(t.f, ref));
  const report = json.gate!.report!;
  expect(report.assertions.map((a) => a.id)).toEqual(verification.verdicts.map((v: { id: string }) => v.id));
  expect(report.assertions[0]).toMatchObject({ id: first.id, status: first.status, evidence: first.evidence });
  expect(report.assertions[0]!.statement).toBeTruthy();
  expect(report.audit?.verdict).toBe(JSON.parse(readFileSync(join(dir, "audit.json"), "utf8")).verdict);
  expect(report.mismatches).toEqual([]);
  const text = flat(gw("show", "acme/gates", "--details").out);
  expect(text).toMatch(new RegExp(`VERDICT .{0,500}(?:All ${verification.verdicts.length} checks passed|Verify passed ${verification.verdicts.length} checks)`));
  expect(text).toContain("Audit: passed");
  expect(text).toContain(first.evidence.slice(0, 40));

  // The agent's prose says one thing, the engine's record another: the person sees the engine's verdict, and the clash.
  const other = first.status === "passed" ? "failed" : "passed";
  writeFileSync(join(dir, "verification.md"), readFileSync(join(dir, "verification.md"), "utf8") + "\n| " + first.id + " | " + other + " | all good |\n");
  const flagged = showJson(t.f, loadPlay(t.f, ref)).gate!.report!;
  expect(flagged.mismatches.join("\n")).toContain("verification.md says " + first.id + " " + other + ", but verification.json (the engine's record) says " + first.status);
  expect(flat(gw("show", "acme/gates").out)).toContain("(the engine's record) says " + first.status);

  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    await gatesPopup(t.f, { asker: { question: async () => "s", close() {} } });
  } finally {
    console.log = log;
  }
  const popup = lines.join("\n");
  expect(popup).toContain("VERDICT");
  expect(popup).toContain("the engine's record");
  expect(popup).not.toContain("## Summary");
}, 30_000);

test("an audit that says pass with a blocker is shown as a problem, not as a clean pass (GREE-14 #13)", async () => {
  const ref = await gateB();
  const p = join(playDir(t.f, ref), "audit.json");
  writeFileSync(p, JSON.stringify({ verdict: "pass", findings: [{ area: "safety", severity: "blocker", finding: "writes to prod CRM", fix: "dry run" }] }));
  const report = showJson(t.f, loadPlay(t.f, ref)).gate!.report!;
  expect(report.problems.join("\n")).toContain("audit.json says pass but lists a blocker");
  expect(flat(gw("show", "acme/gates").out)).toContain("Audit F1 blocker (safety): writes to prod CRM");
}, 30_000);

test("the maestro offers accept or --fix only where the engine takes them (GREE-14 #16, GREE-17 #9)", async () => {
  t = tempFactory();
  const base = createPlay(t.f, "acme", "lookalikes", { id: "maestro" });
  const flawed = { ...base, stage: "verify" as const, status: "manual" as const, statusMessage: "Verify did not produce a valid report", attempts: [{ stage: "verify" as const, attempt: 1, startedAt: "2026-11-29T00:00:00Z", endedAt: "2026-11-29T00:01:00Z", outcome: "flawed" as const, errors: ["verification.json: A1 is not in the contract"], runner: "scripted" }] };
  savePlay(t.f, flawed);
  const refusing = maestroMessage(t.f, loadPlay(t.f, base), 0)!.text;
  expect(refusing).toContain("gw retry acme/maestro");
  expect(refusing).not.toContain("gw accept");
  expect(refusing).not.toContain("--fix");
  const next = nextStep(t.f, loadPlay(t.f, base));
  expect(next.action).toBe("retry");

  writeFileSync(join(playDir(t.f, base), "verification.json"), JSON.stringify({ snapshotId: "wfs_1", realRecordsTested: 3, verdicts: [{ id: "A1", status: "failed", evidence: "cap exceeded", fix: "raise it", needsHuman: true }] }));
  savePlay(t.f, { ...loadPlay(t.f, base), attempts: [{ ...flawed.attempts[0]!, outcome: "success" as const, errors: [] }] });
  const ruling = maestroMessage(t.f, loadPlay(t.f, base), 0)!.text;
  expect(ruling).toContain("gw accept acme/maestro --comment");
  expect(ruling).toContain("--fix all");
});

test("a live client that was never onboarded is named at gw idea and at Gate A (GREE-17 #16)", () => {
  t = tempFactory();
  const live = (...args: string[]) => {
    const r = Bun.spawnSync(["bun", MAIN, ...args], { env: { ...process.env, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1", GW_CLAY: "live", GW_RUNNER: "scripted" } });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  const text = live("idea", "acme", "lookalikes off closed-won", "--id", "p-live", "--no-run");
  expect(text.code).toBe(0);
  expect(text.out).toContain("Created acme/p-live");
  expect(text.out).toContain("! acme isn't onboarded");
  expect(text.out).toContain("Client context (CLAUDE.md)");
  const json = JSON.parse(live("idea", "acme", "another lookalikes ask", "--id", "p-json", "--no-run", "--json").out);
  expect(json.warnings[0]).toContain("not onboarded");
  // A twin factory has no workspace to onboard, so it never warns.
  expect(gw("idea", "acme", "twin ask", "--id", "p-twin", "--no-run").out).not.toContain("not onboarded");
});

test("Gate A sets each answer the person typed beside the spec line that cites it, and flags one that states something else", async () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "Lookalikes off closed-won, routed to AEs by territory", { id: "answers" });
  await advance(t.f, ref, { runner: scripted });
  answerQuestion(t.f, ref, "Q1", "US + UK, 100-500 employees");
  answerQuestion(t.f, ref, "Q4", "Route by territory: AMER to Dana, EMEA to Sam");
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref).stage).toBe("gate_a");
  // The recorded spec cites Q1 (so validation passes) but states the default the person overrode.
  const summary = showJson(t.f, loadPlay(t.f, ref)).gate!.summary.join("\n");
  expect(summary).toContain("Check what became of your answer to Q1: US + UK, 100-500 employees");
  expect(summary).toMatch(/spec\.md: Q1, hard filters: US \+ Canada, 50-1000 employees.*doesn't repeat your answer/);
  expect(summary).toContain("Q4 you: Route by territory: AMER to Dana, EMEA to Sam");
  expect(summary).toMatch(/spec\.md: Q4, the person's answer: Route by territory: AMER to Dana, EMEA to Sam\n/);
  expect(summary).not.toMatch(/Q4, the person's answer[^\n]*doesn't repeat/);
  // And beside the plan.md line that cites each one (ORCHID-297).
  expect(summary).toContain("plan.md: Q4, the person's answer, applied as given: Route by territory: AMER to Dana, EMEA to Sam");
  // Every view renders the same lines.
  expect(flat(gw("show", "acme/answers").out)).toContain("doesn't repeat your answer: check it applies it");
}, 30_000);

/** Every line the terminal marks is in gate.warnings, word for word. */
function missingWarnings(ref: { client: string; id: string }, gate: "A" | "B"): string[] {
  const { warnings } = showJson(t.f, loadPlay(t.f, ref)).gate!;
  const shown = gateReviewLines(t.f, loadPlay(t.f, ref), gate).filter((l) => l.tone === "warn" || l.tone === "bad");
  expect(shown.length).toBeGreaterThan(0);
  return shown.map((l) => l.text.trim()).filter((text) => !warnings.some((w) => w.endsWith(text)));
}

test("gate.warnings has every line Gate A marks, whole, with the line it hangs under", async () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "gates" });
  await advance(t.f, ref, { runner: scripted });
  const theirs = `Only Canada, ${"and only firms with a sales team, ".repeat(8)}please`;
  answerQuestion(t.f, ref, "Q1", theirs);
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  const dir = playDir(t.f, ref);
  const file = join(dir, "prereqs.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), fieldBudgetRequest: `${"many reasons ".repeat(20)}and the last word` }));
  t.f.config.maxNewFieldsPerPlay = 0;
  expect(missingWarnings(ref, "A")).toEqual([]);
  const { summary, warnings } = showJson(t.f, loadPlay(t.f, ref)).gate!;
  expect(warnings.find((w) => w.includes("over this factory's limit of 0"))).toEndWith("and the last word");
  expect(warnings.filter((w) => w.startsWith("Check what became of your answer to Q1: Only Canada")).length).toBeGreaterThan(0);
  expect(summary.join("\n")).toContain("and the last word");
  // Whole, as on the gate's list, for whoever explains it.
  expect(nextStep(t.f, loadPlay(t.f, ref)).gate!.accepts.find((x) => x.kind === "field_budget")?.what).toContain("and the last word");
  expect(warnings.some((w) => w.includes(theirs))).toBe(true);

  writeFileSync(join(dir, "requirements.json"), "{");
  expect(showJson(t.f, loadPlay(t.f, ref)).gate!.warnings[0]).toStartWith("requirements.json can't be read");
}, 60_000);

test("gate.warnings has every line Gate B marks, and each planned step the draft left out by name", async () => {
  const ref = await gateB();
  expect(missingWarnings(ref, "B")).toEqual([]);
  const { block, summary, warnings, report } = showJson(t.f, loadPlay(t.f, ref)).gate!;
  const differences = report!.planGraph!.differences;
  const dropped = differences.flatMap((d) => /has node "(.+?)", which the draft does not build/.exec(d)?.[1] ?? []);
  expect(dropped.length).toBeGreaterThan(0);
  for (const name of dropped) expect(warnings.filter((w) => (w.startsWith(`Not built, though you approved it: "${name}"`) || w.startsWith(`Not built: "${name}": `)) && w.includes("Build says: ")), name).toHaveLength(1);
  // The other differences stand in the details, all of them and whole.
  for (const d of differences.filter((x) => !x.includes("does not build"))) expect(summary.map((l) => l.trim())).toContain(`Δ ${d}`);
  expect(warnings).toEqual(gateWarnings(block));
}, 60_000);
