/**
 * The signal events Greenware makes (ORCHID-739): a play that only listens to a signal goes from Gate A to Gate B with
 * nobody writing an event, every view says the events were made, and a person's own events win.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { signalEventRowIds } from "../src/core/ledger.ts";
import { addMadeEvents, buildEvents } from "../src/core/made-events.ts";
import { loadMadeEvents, MADE_EVENTS_FILE } from "../src/core/made-guard.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir, refString } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateBReport, gateReviewLines } from "../src/core/review.ts";
import { loadSetup } from "../src/core/setup.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { manageTestData, signalEventRows } from "../src/core/test-data.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, decideShown, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
afterEach(() => t?.cleanup());

const scripted = new ScriptedRunner("signal");
const json = (dir: string, file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
const save = (dir: string, file: string, v: unknown) => writeFileSync(join(dir, file), JSON.stringify(v));

/** A people audience the JobChange signal watches; `email` narrows it. */
const watch = (email: string | null) => ({
  audiences: [{ entityType: "people", name: "[GREENWARE] watchlist", description: "Champions", role: "source", key: "audience.source.champions", expectedCount: "3", justification: "no audience fits", query: email === null ? "count from people" : `count from people where email = "${email}"`, filter: { type: "GroupOp", combinationMode: "And", items: email === null ? [] : [{ type: "BinOp", key: "email", dataPath: ["contact_entity_field_values", "field", "email"], operator: "Equal", value: email, entityType: "CONTACT" }] } }],
  external: [{ key: "signal.moves", what: "The JobChange signal", neededBy: "build" }],
  signals: [{ key: "signal.moves", type: "JobChange", name: "[GREENWARE] moves", input: { entityType: "CONTACT", segmentIds: ["audience:[GREENWARE] watchlist"] }, schedule: "weekly" }],
});

interface Seen { stages: string[]; prompts: Record<string, string> }
/** The scripted signal play, with what each stage was asked kept. */
function runner(seen: Seen, over: { prereqs?: ReturnType<typeof watch>; readme?: (text: string) => string } = {}): Runner {
  return { name: "scripted", runStage: async (ctx: StageContext) => {
    seen.stages.push(ctx.stage);
    seen.prompts[ctx.stage] = ctx.prompt;
    const r = await scripted.runStage(ctx);
    if (ctx.stage === "plan" && over.prereqs) {
      const p = json(ctx.dir, "prereqs.json");
      save(ctx.dir, "prereqs.json", { ...p, ...over.prereqs, audiences: [...p.audiences, ...over.prereqs.audiences] });
    }
    if (ctx.stage === "document" && over.readme) writeFileSync(join(ctx.dir, "deliverables/README.md"), over.readme(readFileSync(join(ctx.dir, "deliverables/README.md"), "utf8")));
    return r;
  } };
}

async function approved(id: string, over: Parameters<typeof runner>[1] & { ruling?: string } = {}) {
  t = tempFactory();
  const seen: Seen = { stages: [], prompts: {} };
  const go = runner(seen, over);
  const ref = createPlay(t.f, "acme", "lookalikes", { id });
  await advance(t.f, ref, { runner: go });
  acceptAllDefaults(t.f, ref);
  const atA = await advance(t.f, ref, { runner: go });
  expect(atA.statusMessage).toStartWith("Gate A");
  const gateA = gateReviewLines(t.f, atA, "A").map((l) => l.text).join("\n");
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no closed-won history", comment: over.ruling });
  return { ref, go, seen, gateA };
}

function draftRows(ref: PlayRef) {
  const play = loadPlay(t.f, ref);
  const r = clayx(["workflows", "test-data", "list", snapshotOf(t.f, play)!.workflowId], { factory: t.f, client: loadClient(t.f, "acme"), play: ref, stage: "human", mode: "twin" });
  return (r.json as { data: { id: string; origin: string; label: string; inputs: { fields: Record<string, unknown>; signal: Record<string, unknown> } }[] }).data;
}
const theirs = (n: number) => signalEventRows(JSON.stringify(Array.from({ length: n }, (_, i) => ({ fields: { recordId: 101 + i, domain: "northwind.example" }, signal: { type: "News", observedAt: `2026-12-0${i + 1}` } }))));
const add = (ref: PlayRef, n: number) => manageTestData(t.f, ref, { operation: "add", rows: theirs(n), confirmed: false, signalEvents: true });

describe("a play whose only trigger is a signal", () => {
  test("goes from Gate A to published docs with nobody writing an event, and every view says the events were made", async () => {
    let honest = false;
    const { ref, go, seen, gateA } = await approved("p", { readme: (text) => (honest ? text : text.replace(/tested on .* from real records/, "tested on real events")) });
    expect(gateA).toContain("Greenware makes test events from real records in the audience it watches");
    const b = await advance(t.f, ref, { runner: go });
    expect(b).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(seen.stages.filter((s) => ["build", "verify", "audit"].includes(s))).toEqual(["build", "verify", "audit"]);

    const rows = draftRows(ref);
    expect(rows).toHaveLength(9); // three branches, as many on each as a pass needs
    expect(new Set(rows.map((r) => r.inputs.fields.recordId))).toEqual(new Set([101, 102, 103]));
    expect(seen.prompts.verify).toContain("## Signal events Greenware made");
    for (const r of rows) expect(seen.prompts.verify).toContain(r.id);

    const report = gateBReport(t.f, b);
    expect(report.realRecordsTested).toBe(0);
    expect(report.assertions.find((a) => a.id === "A3")!.status).toBe("passed");
    expect(b.statusMessage).toContain("tested on 3 events Greenware made from real records");
    const lines = gateReviewLines(t.f, b, "B").map((l) => l.text).join("\n");
    expect(lines).toContain("tested on 3 events Greenware made from real records. They show what the workflow does with such an event; nobody observed one.");
    expect(lines).toMatch(/A3 .*PASSED \(on events Greenware made\)/);
    expect(lines).not.toMatch(/real (signal )?events/);

    // It is a note: the flags are the ones this play needed anyway (its waived holdout and no client standards).
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "No closed-won history", ackNoStandards: true });
    const refused = await advance(t.f, ref, { runner: go, maxSteps: 2 });
    expect(refused.attempts.at(-1)).toMatchObject({ stage: "document", outcome: "flawed" });
    expect(refused.attempts.at(-1)!.errors.join()).toContain('must say the workflow was "tested on 3 events Greenware made from real records"');
    expect(seen.prompts.document).toContain('exactly: "tested on 3 events Greenware made from real records"');
    honest = true;
    expect((await advance(t.f, ref, { runner: go })).status).toBe("done");
    // The operator's file says what no real event has shown, in the engine's words.
    const ops = readFileSync(join(playDir(t.f, ref), "ops.md"), "utf8");
    expect(ops).toContain("## Not yet seen on a real event\n\nThese passed only on signal events Greenware made.");
    expect(ops).toMatch(/\n- A3: \S/);
  });

  test("a person's own events win: with enough of them Greenware makes none", async () => {
    const { ref, go, seen } = await approved("p");
    await advance(t.f, ref, { runner: go, maxSteps: 1 });
    expect(add(ref, 3).exitCode).toBe(0);
    const b = await advance(t.f, ref, { runner: go });
    expect(b.stage).toBe("gate_b");
    expect(draftRows(ref)).toHaveLength(3);
    expect(seen.prompts.verify).not.toContain("## Signal events Greenware made");
    expect(gateBReport(t.f, b)).toMatchObject({ realRecordsTested: 3 });
    const report = readFileSync(join(playDir(t.f, ref), "verification.md"), "utf8");
    expect(report).toContain("3 test rows were run: 3 signal events a person added. Greenware counted this itself");
    expect(report).not.toContain("Nobody observed");
    expect(gateBReport(t.f, b).madeEvents).toBeUndefined();
  });

  test("events a person adds later replace the made ones: no verdict can rest on those any more", async () => {
    const { ref, go } = await approved("p");
    await advance(t.f, ref, { runner: go });
    const made = draftRows(ref).map((r) => r.id);
    expect(add(ref, 3).exitCode).toBe(0);
    decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "verify", comment: "test on the events I added" });
    const again = await advance(t.f, ref, { runner: go }); // the scripted Verify still runs the first three rows
    expect(loadMadeEvents(t.f, again)!.events).toEqual([]);
    expect(again.attempts.at(-1)!.errors.join()).toContain("A3");
    expect(draftRows(ref).map((r) => r.id)).toEqual(expect.arrayContaining(made)); // nothing is deleted from Clay
  });

  test("one event of theirs leaves Greenware to make the rest", async () => {
    const { ref, go } = await approved("p");
    await advance(t.f, ref, { runner: go, maxSteps: 1 });
    add(ref, 1);
    const b = await advance(t.f, ref, { runner: go });
    expect(draftRows(ref)).toHaveLength(1 + 3 * 2);
    expect(gateBReport(t.f, b)).toMatchObject({ realRecordsTested: 1, madeEvents: { text: "tested on 2 events Greenware made from real records" } });
  });
});

// Review scene: a report that said "All 3 rows were real signal events observed by Clay" passed unanswered.
test("the engine's own count of the evidence opens every report, whatever the agent wrote", async () => {
  const { ref } = await approved("p");
  const lying = (over: Parameters<typeof runner>[1] = {}): Runner => {
    const inner = runner({ stages: [], prompts: {} }, over);
    return { name: "scripted", runStage: async (ctx: StageContext) => {
      const r = await inner.runStage(ctx);
      const file = join(ctx.dir, "verification.md");
      if (ctx.stage === "verify") writeFileSync(file, readFileSync(file, "utf8").replace(/^(# .*\n)/, "$1\nAll 3 rows were real signal events observed by Clay.\n"));
      return r;
    } };
  };
  const report = () => readFileSync(join(playDir(t.f, ref), "verification.md"), "utf8");
  expect((await advance(t.f, ref, { runner: lying() })).stage).toBe("gate_b");
  const said = "3 test rows were run: 3 signal events Greenware made from real records. Nobody observed the events Greenware made. Greenware counted this itself; where the report below says otherwise, this is right.";
  expect(report()).toContain(said);
  expect(report()).toMatch(/Proven only on events Greenware made: .*A3/);
  expect(report().indexOf(said)).toBeLessThan(report().indexOf("observed by Clay."));
});

describe("a job-change play", () => {
  test("each watched person gets a move on every branch, and their details stay in Clay's test data", async () => {
    const { ref, go, seen } = await approved("moves", { prereqs: watch(null) });
    const b = await advance(t.f, ref, { runner: go });
    expect(b.stage).toBe("gate_b");
    const rows = draftRows(ref);
    const of = (branch: string) => rows.filter((r) => r.label.includes(branch));
    expect([of("should fit").length, of("shouldn't fit").length, of("no usable").length]).toEqual([3, 3, 3]);
    const ada = of("should fit").find((r) => r.inputs.fields.recordId === 101)!;
    expect(ada.inputs.fields).toMatchObject({ first_name: "Ada", email: "ada@northwind.example" });
    expect(ada.inputs.signal).toMatchObject({ type: "JobChange", newCompanyDomain: "globex.example", previousCompanyDomain: "northwind.example" });
    expect(of("no usable")[0]!.inputs.signal).toMatchObject({ newCompany: "", newCompanyDomain: "" });
    expect(rows.every((r) => !/Ada|northwind/.test(r.label))).toBe(true);

    // The signal is still paused: adding rows starts nothing.
    const signals = clayx(["signals", "list"], { factory: t.f, client: loadClient(t.f, "acme"), play: ref, stage: "human", mode: "twin" }).json as { data: { name: string; runStatus: string }[] };
    expect(signals.data.find((x) => x.name === "[GREENWARE] moves")!.runStatus).toBe("Paused");
    expect(seen.prompts.verify).not.toContain("ada@");
    expect(filesHolding("ada@northwind.example")).toEqual([]);
  });

  test("an audience with no records gets events in the plan's shape, and says so", async () => {
    const { ref, go, seen } = await approved("empty", { prereqs: watch("nobody@nowhere.example"), ruling: "[GREENWARE] watchlist: start with nobody on it" });
    const b = await advance(t.f, ref, { runner: go });
    expect(b.stage).toBe("gate_b");
    expect(seen.prompts.verify).toContain("holds no records");
    expect(b.statusMessage).toContain("tested on 3 events Greenware made up from the plan's sample shape");
  });

  test("a refused add is a failed step: the command to run, nothing of the rows, and a retry that works", async () => {
    const { ref, go, seen } = await approved("refused", { prereqs: watch(null) });
    await advance(t.f, ref, { runner: go, maxSteps: 1 });
    injectFault(t.f.root, { command: "workflows test-data add", kind: "approval_required" });
    const held = await advance(t.f, ref, { runner: go });
    expect(held).toMatchObject({ stage: "verify", status: "blocked" });
    expect(held.statusMessage).toMatch(/^Verify couldn't add its test events: Clay is holding the add of 9 rows.*gw test-data acme\/refused add --approve aar_\w+, then gw retry acme\/refused/);
    expect(nextStep(t.f, held)).toMatchObject({ command: "gw retry acme/refused", needsHuman: true, reason: expect.stringContaining("--approve aar_") });
    expect(seen.stages).not.toContain("verify");
    expect(filesHolding("ada@northwind.example")).toEqual([]);
    // Approving the held add doesn't make them the person's events, and the retry finds them instead of adding more.
    const id = /--approve (aar_\w+)/.exec(held.statusMessage!)![1]!;
    expect(manageTestData(t.f, ref, { operation: "add", approvalId: id, confirmed: false }).exitCode).toBe(0);
    expect(signalEventRowIds(t.f, "acme", refString(ref), "twin").size).toBe(0);
    resetForRetry(t.f, ref);
    const b = await advance(t.f, ref, { runner: go });
    expect(b.stage).toBe("gate_b");
    expect(gateBReport(t.f, b)).toMatchObject({ realRecordsTested: 0, madeEvents: { rowIds: [expect.any(String), expect.any(String), expect.any(String)] } });
    expect(draftRows(ref)).toHaveLength(9);
  });

  test("events already in Clay are found again, never made twice; an edited record counts for nothing", async () => {
    const { ref, go } = await approved("again", { prereqs: watch(null) });
    await advance(t.f, ref, { runner: go });
    decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "verify", comment: "run the tests again" });
    expect((await advance(t.f, ref, { runner: go })).stage).toBe("gate_b");
    expect(draftRows(ref)).toHaveLength(9);
    const dir = playDir(t.f, ref);
    // A plan with other cases needs other events; the ones it replaces stay in Clay and support nothing.
    save(dir, "prereqs.json", { ...json(dir, "prereqs.json"), testCases: [{ id: "low", asserts: ["A3"], expect: "ends held", inputs: { signal: { type: "JobChange", confidence: 10 } } }] });
    const old = loadMadeEvents(t.f, loadPlay(t.f, ref))!.events.map((e) => e.rowId);
    expect(addMadeEvents(t.f, loadPlay(t.f, ref))).toBeNull();
    const now = loadMadeEvents(t.f, loadPlay(t.f, ref))!.events;
    expect(new Set(now.map((e) => e.branch))).toEqual(new Set(["moved to a company that should fit", "low: ends held"]));
    expect(now.some((e) => old.includes(e.rowId))).toBe(false);
    expect(draftRows(ref)).toHaveLength(9 + 6);
    save(dir, MADE_EVENTS_FILE, { ...json(dir, MADE_EVENTS_FILE), source: "sample" });
    expect(loadMadeEvents(t.f, loadPlay(t.f, ref))).toBeNull();
  });

  const twin = (args: string[]) => {
    const r = new ClayTwin(t.f.root, { workspaceName: "Acme (twin)", configHome: join(t.f.root, "clients/acme/.clay") }).exec(args, t.f.root, "human")!;
    expect(r.stderr).toBe("");
  };
  /** Narrow the watched audience in Clay to one of its three people. */
  const narrow = (ref: PlayRef) => {
    const id = Object.entries(loadSetup(t.f, ref)!.audiences).find(([k]) => k.includes("watchlist"))![1];
    twin(["audiences", "update", id, "--filter", JSON.stringify(watch("ada@northwind.example").audiences[0]!.filter)]);
  };
  const people = (ref: PlayRef) => [...new Set(loadMadeEvents(t.f, loadPlay(t.f, ref))!.events.map((e) => e.recordId))];

  test("events for people the signal no longer watches support nothing: a narrower audience or another golden record gets its own", async () => {
    const { ref, go } = await approved("narrower", { prereqs: watch(null) });
    await advance(t.f, ref, { runner: go });
    expect(people(ref)).toEqual([101, 102, 103]);
    const old = loadMadeEvents(t.f, loadPlay(t.f, ref))!.events.map((e) => e.rowId);
    narrow(ref);
    decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "verify", comment: "the audience is smaller now" });
    // The scripted Verify runs the oldest rows, which are about all three: they prove nothing now.
    const stale = await advance(t.f, ref, { runner: go });
    expect([stale.stage, stale.status]).toEqual(["verify", "manual"]);
    expect(stale.statusMessage).toContain("A3 cites 0 distinct verified real rows");
    expect(people(ref)).toEqual([101]);
    // On the new ones, about the one person left, it passes.
    twin(["workflows", "test-data", "delete", snapshotOf(t.f, stale)!.workflowId, "--rows", old.join(",")]);
    resetForRetry(t.f, ref);
    expect((await advance(t.f, ref, { runner: go })).stage).toBe("gate_b");
    expect(people(ref)).toEqual([101]);

    const standards = join(playDir(t.f, ref), ".greenware", "context", "client", "standards.json");
    const golden = { key: "contact.vip", rule: "Always contact", version: 1, by: "pat", at: "2026-01-01T00:00:00Z", golden: [{ entityType: "people", recordId: 103, expect: "contacted" }] };
    const file = existsSync(standards) ? JSON.parse(readFileSync(standards, "utf8")) : { standards: [] };
    writeFileSync(standards, JSON.stringify({ ...file, standards: [...file.standards, golden] }));
    expect(addMadeEvents(t.f, loadPlay(t.f, ref))).toBeNull();
    expect(people(ref)).toEqual([103, 101]);
  });

  test("a signal the person kept is the one the events are for: its audience, not the plan's", async () => {
    const { ref, go } = await approved("kept", { prereqs: watch(null) });
    await advance(t.f, ref, { runner: go });
    const file = join(playDir(t.f, ref), "setup.json");
    const { mac: _mac, ...setup } = JSON.parse(readFileSync(file, "utf8")) as { mac: string; external: { key: string; asks?: { signal?: object } }[] };
    const keep = (kept: object) => writeSignedRecord(t.f, file, "setup.json", { ...setup, external: setup.external.map((x) => (x.key === "signal.moves" ? { ...x, status: "done", value: "sig_theirs", kept } : x)) });
    keep({ config: setup.external.find((x) => x.key === "signal.moves")!.asks!.signal, watches: ["audseg_closedwon45d"] });
    expect(addMadeEvents(t.f, loadPlay(t.f, ref))).toBeNull();
    const events = loadMadeEvents(t.f, loadPlay(t.f, ref))!;
    expect(events.source).toBe("records");
    // Its audience holds companies, the plan's people.
    const now = draftRows(ref).filter((r) => events.events.some((e) => e.rowId === r.id));
    expect(now.length).toBeGreaterThan(0);
    expect(now.filter((r) => "first_name" in r.inputs.fields)).toEqual([]);
    // Nothing on file says who it watches: no real person is guessed.
    keep({});
    expect(addMadeEvents(t.f, loadPlay(t.f, ref))).toBeNull();
    expect(loadMadeEvents(t.f, loadPlay(t.f, ref))).toMatchObject({ source: "sample", why: "Greenware has no record of who the signal you kept watches" });
  });

  test("a full dataset keeps the older events only while they are about the people watched now", async () => {
    const { ref, go } = await approved("full", { prereqs: watch(null) });
    await advance(t.f, ref, { runner: go });
    const play = loadPlay(t.f, ref);
    const wf = snapshotOf(t.f, play)!.workflowId;
    // Rows that a stage typed fill it up.
    const filler = Array.from({ length: 41 }, (_, i) => ({ inputs: { fields: {}, signal: { type: "JobChange" } }, label: `filler ${i}` }));
    expect(clayx(["workflows", "test-data", "add", wf, "--rows", JSON.stringify(filler)], { factory: t.f, client: loadClient(t.f, "acme"), play: ref, stage: "verify", mode: "twin" }).exitCode).toBe(0);
    const dir = playDir(t.f, ref);
    save(dir, "prereqs.json", { ...json(dir, "prereqs.json"), testCases: [{ id: "low", asserts: ["A3"], expect: "ends held", inputs: { signal: { type: "JobChange", confidence: 10 } } }] });
    expect(addMadeEvents(t.f, loadPlay(t.f, ref))).toBeNull();
    expect(people(ref)).toEqual([101, 102, 103]);
    narrow(ref);
    expect(addMadeEvents(t.f, loadPlay(t.f, ref))).toBeNull();
    expect(loadMadeEvents(t.f, loadPlay(t.f, ref))).toMatchObject({ source: "none", why: "The draft's test data is full (50 rows)", events: [] });
  });
});

/** Factory files holding a text, less simulated Clay's own store. */
function filesHolding(text: string): string[] {
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (n === "twin" || /twin.*\.json$/.test(n) || !existsSync(p)) return [];
    return statSync(p).isDirectory() ? walk(p) : readFileSync(p, "utf8").includes(text) ? [p] : [];
  });
  return walk(t.f.root);
}

test("Clay's own error is never passed on when it quotes a row", async () => {
  const { ref, go } = await approved("quoted", { prereqs: watch(null) });
  await advance(t.f, ref, { runner: go, maxSteps: 1 });
  injectFault(t.f.root, { command: "workflows test-data add", kind: "error", exitCode: 1, code: "bad_request", message: "row 1 (ada@northwind.example) is not valid" });
  const held = await advance(t.f, ref, { runner: go });
  expect(held).toMatchObject({ stage: "verify", status: "blocked" });
  expect(held.statusMessage).toContain("Verify couldn't add its test events: Clay refused 9 rows (bad_request). Nothing ran and nothing was spent.");
  expect(held.statusMessage).toContain("gw retry acme/quoted tries again; or add your own: gw test-data acme/quoted add --signal-event <file>");
  expect(filesHolding("ada@northwind.example")).toEqual([]);
});

test("an add whose answer is lost is recognised on the retry, not sent twice", async () => {
  const { ref, go } = await approved("lost", { prereqs: watch(null) });
  await advance(t.f, ref, { runner: go, maxSteps: 1 });
  injectFault(t.f.root, { command: "workflows test-data add", kind: "timeout" });
  const lost = await advance(t.f, ref, { runner: go });
  expect(lost).toMatchObject({ stage: "verify", status: "blocked" });
  expect(lost.statusMessage).toContain("Clay gave no answer to the add of 9 rows");
  // The add keeps the draft for the 30 seconds it still has to land. They pass here at once.
  const holds = join(t.f.root, ".greenware", "locks", "drafts", "acme");
  const names = readdirSync(holds).filter((x) => x.endsWith(".json"));
  expect(names).toHaveLength(1);
  const held = JSON.parse(readFileSync(join(holds, names[0]!), "utf8")) as { until: number };
  expect(held.until).toBeGreaterThan(uptime());
  writeFileSync(join(holds, names[0]!), JSON.stringify({ ...held, until: uptime() }));
  resetForRetry(t.f, ref);
  expect((await advance(t.f, ref, { runner: go })).stage).toBe("gate_b");
  expect(draftRows(ref)).toHaveLength(9);
});

describe("what an event holds", () => {
  const records = [{ id: 7, fields: { full_name: "Ada Park", email: "ada@old.example", company_name: "Old Co", domain: "old.example", job_title: "VP Finance" } }, { id: 8, fields: { full_name: "Ravi", domain: "peer.example", company_name: "Peer" } }];
  const base = { type: "JobChange", records, cases: [], need: 1, room: 50, paths: [], topic: "", today: new Date("2026-12-24T00:00:00Z") };

  test("the fields the built workflow reads are filled under the names it reads them by", () => {
    const [fit] = buildEvents({ ...base, paths: ["new_experience.company_domain", "new_experience.title", "mystery"] });
    expect(fit!.inputs.signal).toMatchObject({ new_experience: { company_domain: "peer.example", title: "VP Finance" }, observedAt: "2026-12-23" });
    expect(fit!.inputs.signal).not.toHaveProperty("mystery");
  });

  test("a plan's case keeps its event and settings, on the real record's identity", () => {
    const cases = [{ id: "same-company", asserts: [], expect: "ends held", inputs: { fields: { email: "x@a.example", domain: "a.example", owner_id: "" }, signal: { newCompanyDomain: "a.example", confidence: 95 } } }];
    const made = buildEvents({ ...base, cases })[1]!;
    expect(made.branch).toBe("same-company: ends held");
    expect(made.inputs.fields).toMatchObject({ recordId: 7, email: "ada@old.example", domain: "old.example", owner_id: "" });
    expect(made.inputs.signal).toEqual({ newCompanyDomain: "old.example", confidence: 95 }); // still a move to the same company
  });

  test("never more than the dataset has room for", () => {
    const cases = Array.from({ length: 8 }, (_, i) => ({ id: `c${i}`, asserts: [], expect: "x", inputs: { signal: { n: i } } }));
    const made = buildEvents({ ...base, cases, need: 10, room: 20 });
    expect(made).toHaveLength(18);
    expect(new Set(made.map((m) => m.branch)).size).toBe(9);
  });
});
