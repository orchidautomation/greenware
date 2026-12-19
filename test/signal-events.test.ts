/**
 * A signal-triggered play gets real test rows through `gw test-data add --signal-event`, so Verify checks its
 * assertions, golden records included, with nothing hand-typed in Clay and nothing waived (GitHub #196, ORCHID-498).
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { clayx } from "../src/clay/clayx.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { readLedger, signalEventRowIds } from "../src/core/ledger.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, refString } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateBReport, gateReviewLines } from "../src/core/review.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { parseGolden, setStandard } from "../src/core/standards.ts";
import { manageTestData, signalEventRows } from "../src/core/test-data.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

let t: TempFactory;
afterEach(() => t?.cleanup());

const event = (recordId: number, domain: string) => ({ fields: { recordId, domain }, signal: { type: "News", topic: "Fundraising", observedAt: "2026-12-01" } });
const EVENTS = [event(101, "northbeam.io"), event(102, "ledgerly.com"), event(103, "pathwise.ai")];
const add = (ref: PlayRef, events: unknown, trigger?: string) =>
  manageTestData(t.f, ref, { operation: "add", rows: signalEventRows(JSON.stringify(events)), trigger, confirmed: false, signalEvents: true });

function draftRows(ref: PlayRef) {
  const play = loadPlay(t.f, ref);
  const r = clayx(["workflows", "test-data", "list", snapshotOf(t.f, play)!.workflowId], { factory: t.f, client: loadClient(t.f, "acme"), play: ref, stage: "human", mode: "twin" });
  return (r.json as { data: Array<{ id: string; origin: string; inputs: Record<string, unknown>; lastRun?: unknown }> }).data;
}

/** A signal play with one golden record, run to Gate A, approved, then Built up to the point Verify would start. */
async function built(id: string) {
  t = tempFactory({ gold: true });
  setStandard(t.f, "acme", { key: "customer.definition", rule: "customers are excluded", golden: [parseGolden("companies:101=excluded as a customer")], by: "sam" });
  const ref = createPlay(t.f, "acme", "lookalikes", { id });
  const runner = new ScriptedRunner("signal");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  return { ref, runner };
}

test("Gate A shows the event shape and the command; Verify waits for a person's events, then verifies every assertion on them", async () => {
  const { ref, runner } = await built("signal-happy");
  const gateA = gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text);
  const at = gateA.indexOf("This plan listens to a signal, which has no test rows of its own: after Build, Verify stops until you add 3 or more real signal events:");
  expect(at).toBeGreaterThan(-1);
  expect(gateA.slice(at + 1, at + 4)).toEqual([
    "  gw test-data acme/signal-happy add --signal-event <file>   then: gw retry acme/signal-happy",
    '  <file> holds one event or an array: [{"fields": {"recordId": 101, "domain": "…"}, "signal": {"type": "News", "…": "…"}}]',
    "  include an event for each golden record: companies 101 (std:customer.definition)",
  ]);

  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  const stopped = await advance(t.f, ref, { runner });
  expect(stopped).toMatchObject({ stage: "verify", status: "blocked" });
  expect(stopped.statusMessage).toContain("holds 0 of the 3 a pass needs");
  expect(stopped.statusMessage).toContain("gw test-data acme/signal-happy add --signal-event <file>");
  expect(nextStep(t.f, stopped)).toMatchObject({ action: "retry", command: "gw retry acme/signal-happy", needsHuman: true });

  // A recordId row is still refused, and the refusal says what to do instead.
  const refused = manageTestData(t.f, ref, { operation: "add", rows: '[{"recordId":101}]', confirmed: false });
  expect(refused.exitCode).toBe(2);
  expect(refused.stderr).toContain("Only audience triggers hold record test samples");
  expect(refused.stderr).toContain("gw test-data acme/signal-happy add --signal-event <file>");

  expect(add(ref, EVENTS).exitCode).toBe(0);
  const rows = draftRows(ref);
  expect(rows.map((r) => [r.origin, Object.keys(r.inputs)])).toEqual(Array(3).fill(["manual", ["fields", "signal"]]));
  expect([...signalEventRowIds(t.f, "acme", refString(ref), "twin")]).toEqual(rows.map((r) => r.id));
  expect(renderStagePrompt(t.f, loadPlay(t.f, ref), "verify", [])).toContain(`## Signal events a person added`);

  resetForRetry(t.f, ref);
  const reviewed = await advance(t.f, ref, { runner });
  expect(reviewed).toMatchObject({ stage: "gate_b", status: "gate" });
  const report = gateBReport(t.f, reviewed);
  // Every assertion that rows prove passed, the golden record's included, on the person's rows (A2 is the gold backtest).
  expect(report.assertions.map((a) => [a.id, a.status])).toEqual([["A1", "passed"], ["A2", "unverified"], ["A3", "passed"], ["A4", "passed"], ["A5", "passed"]]);
  expect(report.assertions.find((a) => a.id === "A5")!.statement).toStartWith("std:customer.definition");
  expect(report.realRecordsTested).toBe(3);
  expect(report.signalEventRows).toEqual(rows.map((r) => r.id));
  expect(draftRows(ref).every((r) => r.lastRun)).toBe(true);
  expect(gateReviewLines(t.f, reviewed, "B").map((l) => l.text)).toContain(`  3 tested rows are signal events a person added (Clay lists them as manual): ${rows.map((r) => r.id).join(", ")}`);
  // A2 (the gold backtest) is unverified on signal events, so ORCHID-244 requires --accept-unverified.
  decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Signal-event test rows do not overlap closed-won gold" });
}, 120_000);

test("rows typed in by any other path never count: Verify still waits for the person's events", async () => {
  const { ref, runner } = await built("signal-typed");
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner });
  const rows = JSON.stringify(EVENTS.map((e) => ({ inputs: e })));
  // The same rows added by value, as a person or as a stage agent, carry no record of being signal events.
  expect(manageTestData(t.f, ref, { operation: "add", rows, confirmed: false }).exitCode).toBe(0);
  const play = loadPlay(t.f, ref);
  const wf = snapshotOf(t.f, play)!.workflowId;
  expect(clayx(["workflows", "test-data", "add", wf, "--rows", rows], { factory: t.f, client: loadClient(t.f, "acme"), play, stage: "verify", mode: "twin" }).exitCode).toBe(0);
  expect(signalEventRowIds(t.f, "acme", refString(ref), "twin").size).toBe(0);
  resetForRetry(t.f, ref);
  const stopped = await advance(t.f, ref, { runner });
  expect(stopped).toMatchObject({ stage: "verify", status: "blocked" });
  expect(stopped.statusMessage).toContain("holds 0 of the 3");
});

test("an add Clay holds for approval records the rows when the person approves it", async () => {
  const { ref, runner } = await built("signal-held");
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner });
  injectFault(t.f.root, { command: "workflows test-data add", kind: "approval_required" });
  const held = add(ref, EVENTS);
  expect(held.exitCode).toBe(1);
  const id = (JSON.parse(held.stderr) as { error: { details: { actionApprovalRequestId: string } } }).error.details.actionApprovalRequestId;
  expect(signalEventRowIds(t.f, "acme", refString(ref), "twin").size).toBe(0);
  expect(manageTestData(t.f, ref, { operation: "add", approvalId: id, confirmed: false }).exitCode).toBe(0);
  expect([...signalEventRowIds(t.f, "acme", refString(ref), "twin")]).toEqual(draftRows(ref).map((r) => r.id));
  // The ledger keeps row ids, never the events themselves.
  expect(JSON.stringify(readLedger(t.f, "acme").calls)).not.toContain("northbeam.io");
});

test("an add response that lists the whole dataset counts only the events that were sent", async () => {
  const { ref, runner } = await built("signal-echo");
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner });
  const sent = (JSON.parse(signalEventRows(JSON.stringify(EVENTS))) as Array<{ inputs: unknown }>).map((r, i) => ({ id: `wfts_new${i + 1}`, inputs: r.inputs }));
  const data = [{ id: "wfts_typed", inputs: { fields: { recordId: 7 }, signal: { type: "News" } } }, ...sent];
  // Clay's help doesn't say whether `add` returns only the new rows, so a fake live Clay returns an older one too.
  const before = process.env.GW_CLAY_BIN;
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, [
    `"workflows get") echo '{"id":"wf_twin1","publishedSnapshotId":null}';;`,
    `"workflows graph") echo '{"summary":{"triggers":[{"id":"trg_1","triggerType":"audience_signal"}]}}';;`,
    `"workflows test-data") echo '${JSON.stringify({ trigger: { id: "trg_1" }, data })}';;`,
  ].join("\n"));
  t.f.config.clay = "live";
  try {
    const r = add(ref, EVENTS);
    expect([r.exitCode, r.stderr]).toEqual([0, ""]);
    expect([...signalEventRowIds(t.f, "acme", refString(ref), "live")]).toEqual(["wfts_new1", "wfts_new2", "wfts_new3"]);
  } finally {
    if (before === undefined) delete process.env.GW_CLAY_BIN;
    else process.env.GW_CLAY_BIN = before;
  }
});

test("--signal-event is refused before Build, and for a trigger that isn't a signal one", async () => {
  const { ref, runner } = await built("signal-early");
  expect(() => add(ref, EVENTS)).toThrow("has no draft workflow yet");
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner });
  expect(() => add(ref, EVENTS, "trg_other")).toThrow("--trigger trg_other is not an audience_signal trigger");
});

test("--signal-event is refused on a draft without a signal trigger", async () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "scheduled" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner, maxSteps: 1 });
  expect(() => add(ref, EVENTS)).toThrow("draft has no audience_signal trigger");
});

test("a signal-event file is one {fields, signal} event or up to 50 of them", () => {
  expect(JSON.parse(signalEventRows(JSON.stringify(EVENTS[0])))).toEqual([{ inputs: EVENTS[0], label: "signal event 1" }]);
  expect(JSON.parse(signalEventRows(JSON.stringify([{ ...EVENTS[1], label: "Ledgerly raised" }])))[0].label).toBe("Ledgerly raised");
  const bad = (value: unknown) => () => signalEventRows(JSON.stringify(value));
  expect(() => signalEventRows("not json")).toThrow("not valid JSON");
  expect(bad([{ recordId: 101 }])).toThrow('event 1 is not a signal event; each event is {"fields": {…}, "signal": {…}}');
  expect(bad([EVENTS[0], { fields: {}, signal: { type: "News" } }])).toThrow("event 2 is not a signal event");
  expect(bad([])).toThrow("0 events");
  expect(bad(Array(51).fill(EVENTS[0]))).toThrow("51 events");
  expect(bad({ fields: { blob: "x".repeat(100_000) }, signal: { type: "News" } })).toThrow("over 100 KB");
});
