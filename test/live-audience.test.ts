import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { clearFaults, injectFault } from "../src/clay/twin-faults.ts";
import { RECORDS } from "../src/clay/twin-records.ts";
import { snapshotOf } from "../src/core/checks.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { loadApproval } from "../src/core/gates.ts";
import { gateBAudienceNote, LIVE_AUDIENCE_FILE, liveAudienceDocErrors, recordedAudiences } from "../src/core/live-audience.ts";
import { createPlay, loadPlay, playDir, readEvents, type PlayRef, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { blockLines, gateBlock, liveCostsOf, marked } from "../src/core/gate-block.ts";
import { gateBLines, gateBReport } from "../src/core/review.ts";
import { loadSetup } from "../src/core/setup.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, decideShown, type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

const scripted = new ScriptedRunner("lookalikes");
/** The cut Gate A creates for the lookalikes plan (prereqs.json), as Plan named it. */
const PLANNED = "[GREENWARE] lookalikes-01: qualified";
const RENAMED = "[GREENWARE] lookalikes-01: AE review queue";

function runner(over: Partial<Record<string, (ctx: StageContext) => Promise<void> | void>> = {}): Runner {
  return {
    name: "live-audience",
    runStage: async (ctx) => {
      const r = await scripted.runStage(ctx);
      await over[ctx.stage]?.(ctx);
      return r;
    },
  };
}

const call = (ref: PlayRef, stage: "human" | "build", args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage, play: ref, mode: "twin" });
const twinState = () => join(t.f.root, ".greenware", "twin", "state.json");

/** A person's edit in Clay, outside Greenware: the twin's saved audience changes under the play. */
function editTwinAudience(id: string, change: (a: Record<string, unknown>) => Record<string, unknown> | null, add?: Record<string, unknown>) {
  const s = JSON.parse(readFileSync(twinState(), "utf8")) as { audiences: Array<Record<string, unknown> | null> };
  s.audiences = s.audiences.map((a) => (a && a.id === id ? change(a) : a));
  if (add) s.audiences.push(add);
  writeFileSync(twinState(), JSON.stringify(s));
}

/**
 * Runs the lookalikes play to Gate B. Build points the trigger at the cut Gate A created (the scripted build leaves
 * it on no audience); `afterBuild` stands for what a person does in Clay before Gate B.
 */
async function toGateB(afterBuild?: (ref: PlayRef, audienceId: string) => void, runsOn?: string) {
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-01" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
  const audienceId = loadSetup(t.f, ref)!.audiences[PLANNED]!;
  let pointed = false;
  const build = (ctx: StageContext) => {
    if (pointed) return;
    pointed = true;
    const graph = call(ctx.play, "human", ["workflows", "graph", "get", JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")).workflowId, "--mode", "full"]).json as { summary: { workflowId: string; triggers: { id: string }[] } };
    const r = call(ctx.play, "build", ["workflows", "triggers", "update", graph.summary.triggers[0]!.id, "--input", JSON.stringify({ segmentId: runsOn ?? audienceId })]);
    expect(r.exitCode).toBe(0);
    // Nobody is in these cuts yet, and a trigger's test rows come from the audience it runs on: Verify's come by record id.
    const rows = RECORDS.companies.slice(0, 3).map(({ id }) => ({ recordId: id }));
    const added = call(ctx.play, "build", ["workflows", "test-data", "add", graph.summary.workflowId, "--trigger", graph.summary.triggers[0]!.id, "--rows", JSON.stringify(rows)]);
    expect(added).toMatchObject({ exitCode: 0 });
    afterBuild?.(ctx.play, audienceId);
  };
  const play = await advance(t.f, ref, { runner: runner({ build }), maxSteps: 20 });
  expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
  return { ref, play, audienceId };
}

const showText = (ref: PlayRef) => gateBLines(gateBReport(t.f, loadPlay(t.f, ref))).map((l) => marked(l).text).join("\n");

describe("Gate B compares the audience that will run with the plan's (ORCHID-299)", () => {
  test("the plan's own audience, unchanged: Gate B names it from Clay and flags nothing", async () => {
    t = tempFactory();
    const { ref, play, audienceId } = await toGateB();
    expect(play.statusMessage).not.toContain("changed since Plan");
    const rec = recordedAudiences(playDir(t.f, ref))!;
    expect(rec).toMatchObject({ at: "gate_b", audiences: [{ audienceId, name: PLANNED, count: 0, plan: { origin: "new", name: PLANNED }, mismatches: [] }] });
    const text = showText(ref);
    expect(text).toContain(`    Audience in Clay: "${PLANNED}" (${audienceId}) · 0 records`);
    expect(text).not.toMatch(/^! .*audience/m);
  }, 240_000);

  test("an audience renamed after Plan is shown as changed, and approving still goes through", async () => {
    t = tempFactory();
    const { ref, play, audienceId } = await toGateB((_, id) => editTwinAudience(id, (a) => ({ ...a, name: RENAMED })));
    const said = `audience changed since Plan: "${PLANNED}" → "${RENAMED}" (${audienceId})`;
    expect(play.statusMessage).toContain(said);
    const text = showText(ref);
    expect(text).toContain(`! ${said}`);
    expect(text).toContain(`    Audience in Clay: "${RENAMED}" (${audienceId}) · 0 records`);
    // Shown, not blocked: the person approves the audience that will run.
    expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data", ackNoStandards: true })).not.toThrow();
  }, 240_000);

  test("an approval that was only recorded is finished on the audience's size as it is now: grown since, it is asked again", async () => {
    t = tempFactory();
    const { ref, play } = await toGateB(undefined, "audseg_closedwon45d");
    const yes = { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data", ackNoStandards: true } as const;
    // As a gw killed right after recording the approval leaves it.
    decideShown(t.f, ref, yes);
    savePlay(t.f, play);
    RECORDS.companies.push({ ...RECORDS.companies[0]!, id: 199 });
    try {
      const back = await advance(t.f, ref, { runner: scripted, maxSteps: 0 });
      expect([back.stage, back.status]).toEqual(["gate_b", "gate"]);
      expect(back.statusMessage).toContain("runs on: 3 records → 4 records");
      expect(showText(ref)).toContain("(audseg_closedwon45d) · 4 records");
      // Clay away while it is counted: publishing is next, so the approval ends and the person is asked again.
      decideShown(t.f, ref, yes);
      savePlay(t.f, play);
      injectFault(t.f.root, { command: "audiences records search-count", kind: "error", exitCode: 5, code: "network_error", message: "connection reset" });
      expect((await advance(t.f, ref, { runner: scripted, maxSteps: 0 })).statusMessage).toContain("it no longer applies: Clay is unavailable, so what the gate showed can't be checked: clay audiences records search-count failed (exit 5)");
      expect(loadApproval(t.f, ref, "B")?.voided).toBeDefined();
      clearFaults(t.f.root);
      decideShown(t.f, ref, yes);
      savePlay(t.f, play);
      expect((await advance(t.f, ref, { runner: scripted, maxSteps: 0 })).stage).toBe("publish");
    } finally {
      RECORDS.companies.pop();
    }
  }, 240_000);

  test("the cost goes by the audience the draft names once golive.md is applied, and the plan's numbers only by the plan's own", async () => {
    t = tempFactory();
    const { ref } = await toGateB(undefined, "audseg_closedwon45d");
    const pass = () => liveCostsOf(t.f, loadPlay(t.f, ref)).pass;
    expect(pass()).toMatchObject({ runs: 40, by: "expects", how: ", for the 40 companies the plan expects (it takes 3 now)" });
    // Another audience at go-live: 5,000 there, and the plan's source still holds 3.
    editTwinAudience("none", (a) => a, { ...JSON.parse(readFileSync(twinState(), "utf8")).audiences.find((a: { name?: string } | null) => a?.name === PLANNED), id: "audseg_big", name: "Everybody" });
    appendFileSync(join(playDir(t.f, ref), "golive.md"), '- trigger audience_scheduled segmentId: "audseg_closedwon45d" → "audseg_big"\n');
    gateBAudienceNote(t.f, ref, (args) => call(ref, "human", args));
    const file = join(playDir(t.f, ref), LIVE_AUDIENCE_FILE);
    const rec = JSON.parse(readFileSync(file, "utf8"));
    expect(rec.audiences.map((a: { audienceId: string }) => a.audienceId)).toEqual(["audseg_big"]);
    const holds = (count: number | null) => writeFileSync(file, JSON.stringify({ ...rec, audiences: [{ ...rec.audiences[0], count }] }));
    holds(5000);
    expect(pass()).toMatchObject({ runs: 5000, by: "today", how: ", for the 5,000 companies it takes now" });
    expect(blockLines(gateBlock(t.f, loadPlay(t.f, ref), "B")).map((l) => l.text).join("\n")).toContain("It reaches 5,000 companies now, in \"Everybody\"");
    holds(null);
    expect(pass()).toEqual({ why: "Clay gave no count of its audience, and that isn't known to be the plan's", then: expect.stringContaining("Open its audience in Clay") });
    // With a waterfall in the draft, Clay's estimate is only an average of its providers.
    expect(liveCostsOf(t.f, loadPlay(t.f, ref)).record!.atLeast).toEqual([]);
    const { signRecord } = await import("../src/core/integrity.ts");
    const snapshot = join(playDir(t.f, ref), "snapshot.json");
    const { mac: _mac, ...raw } = JSON.parse(readFileSync(snapshot, "utf8"));
    Object.values(raw.draftNodes as Record<string, { nodeType?: string }>).find((n) => n.nodeType === "tool")!.nodeType = "waterfall";
    writeFileSync(snapshot, JSON.stringify(signRecord(t.f.root, raw)));
    expect(liveCostsOf(t.f, loadPlay(t.f, ref)).record!.atLeast).toEqual([expect.stringContaining("takes the average of a waterfall's providers")]);
  }, 240_000);

  test("a trigger on an audience the plan doesn't name, or one Clay no longer has, is flagged", async () => {
    t = tempFactory();
    const { ref } = await toGateB();
    const snap = snapshotOf(t.f, ref)!;
    const trigger = Object.keys(snap.triggerSettings!)[0]!;
    const read = (args: string[]) => call(ref, "human", args);
    // What the engine reads: the snapshot's trigger settings, so point the record at another audience as Build would have.
    const withAudience = (segmentId: string) => {
      const p = join(playDir(t.f, ref), "snapshot.json");
      const raw = JSON.parse(readFileSync(p, "utf8"));
      raw.triggerSettings[trigger].segmentId = segmentId;
      return raw;
    };
    const original = readFileSync(join(playDir(t.f, ref), "snapshot.json"), "utf8");
    const other = { ...(JSON.parse(readFileSync(twinState(), "utf8")).audiences.find((a: { name?: string } | null) => a?.name === PLANNED)), id: "audseg_other", name: "[GREENWARE] someone else's cut" };
    editTwinAudience("none", (a) => a, other);
    // snapshot.json is engine-signed; an edited one is ignored, so sign the test's copy the way the engine does.
    const { signRecord } = await import("../src/core/integrity.ts");
    for (const [id, expected] of [
      ["audseg_other", `runs on audience "[GREENWARE] someone else's cut" (audseg_other), which the plan doesn't name`],
      ["audseg_gone", "audience audseg_gone no longer exists in Clay"],
    ] as const) {
      const { mac: _mac, ...raw } = withAudience(id);
      writeFileSync(join(playDir(t.f, ref), "snapshot.json"), JSON.stringify(signRecord(t.f.root, raw)));
      expect(gateBAudienceNote(t.f, ref, read)).toBe(` · ${expected}`);
      expect(showText(ref)).toContain(`! ${expected}`);
    }
    writeFileSync(join(playDir(t.f, ref), "snapshot.json"), original);
  }, 240_000);
});

describe("Document describes the audience the published workflow runs on (ORCHID-299)", () => {
  test("Document waits when Clay can't be read, then must name the live audience, not the plan's", async () => {
    t = tempFactory();
    const { ref, audienceId } = await toGateB((_, id) => editTwinAudience(id, (a) => ({ ...a, name: RENAMED })));
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data", ackNoStandards: true });

    // Clay unreachable when Document starts: the stage waits instead of writing docs from the plan.
    injectFault(t.f.root, { command: "audiences records search-count", kind: "error", exitCode: 5, code: "network_error", message: "connection reset", times: 2 });
    let written = 0;
    const unread = runner({ document: () => void written++ });
    let play = await advance(t.f, ref, { runner: unread, maxSteps: 10 });
    expect(play).toMatchObject({ stage: "document", status: "ready", wait: { kind: "network", source: "clay" } });
    expect(JSON.stringify(readEvents(t.f, ref))).toContain(`Document needs the live trigger and its audience, but cannot count audience ${audienceId} (search-count exit 5)`);
    // The next try reads Clay again before any agent starts: still unreachable, still nothing written from the plan.
    play = await advance(t.f, ref, { runner: unread, maxSteps: 10 });
    expect(play).toMatchObject({ stage: "document", status: "ready", wait: { kind: "network", tries: 2 } });
    expect(written).toBe(0);
    expect(existsSync(join(playDir(t.f, ref), "deliverables", "README.md"))).toBe(false);
    // The record says the read failed and names no audience, so Gate B's earlier read isn't passed off as this one.
    expect(recordedAudiences(playDir(t.f, ref))).toMatchObject({ at: "document", audiences: [], error: expect.stringContaining("cannot count audience") });

    // The first attempt writes the README from the plan alone (no live audience): validation names each missing fact.
    // The retry is the scripted agent as the prompt asks, copying them from audience-live.json.
    let attempt = 0;
    const document = (ctx: StageContext) => {
      if (++attempt > 1) return;
      const p = join(ctx.dir, "deliverables", "README.md");
      writeFileSync(p, readFileSync(p, "utf8").replace(/\nRuns on the saved audience[\s\S]*?(?=\n## Cost)/, ""));
    };
    play = await advance(t.f, ref, { runner: runner({ document }), maxSteps: 10 });
    expect(play).toMatchObject({ stage: "document", status: "done" });
    const firstErrors = play.attempts.filter((x) => x.stage === "document" && x.outcome === "flawed").at(-1)!.errors.join(" ");
    expect(firstErrors).toContain(`deliverables/README.md must describe the audience the workflow runs on (trigger audience_scheduled, read from Clay into ${LIVE_AUDIENCE_FILE}), but it lacks its name "${RENAMED}", its id ${audienceId}, its member count (0, written as "0 records"), its filter`);
    const rec = recordedAudiences(playDir(t.f, ref))!;
    expect(rec).toMatchObject({ at: "document", audiences: [{ audienceId, name: RENAMED, plan: { name: PLANNED } }] });
    const readme = readFileSync(join(playDir(t.f, ref), "deliverables", "README.md"), "utf8");
    expect(readme).toContain(RENAMED);
    expect(liveAudienceDocErrors(playDir(t.f, ref), readme)).toEqual([]);
  }, 400_000);

  test("a README that writes the count without saying what it counts, or reflows the filter, is read correctly", () => {
    t = tempFactory();
    const dir = join(t.f.root, "doc-check");
    const { mkdirSync } = require("node:fs") as typeof import("node:fs");
    mkdirSync(dir, { recursive: true });
    const filter = { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "audf_x", operator: "Equal", value: "held" }] };
    const { canonical } = require("../src/core/integrity.ts") as typeof import("../src/core/integrity.ts");
    writeFileSync(join(dir, LIVE_AUDIENCE_FILE), JSON.stringify({
      checkedAt: "2026-12-02T00:00:00Z", at: "document", workflowId: "wf_1",
      audiences: [{ triggerId: "trg_1", triggerType: "audience_scheduled", audienceId: "audseg_1", name: "Closed-won 45d", entityType: "companies", filter, filterText: canonical(filter), count: 1234, plan: null, mismatches: [] }],
    }));
    const filterLines = JSON.stringify(JSON.parse(canonical(filter)), null, 2);
    expect(liveAudienceDocErrors(dir, `Closed-won 45d (audseg_1), 1,234 records.\n\`\`\`json\n${filterLines}\n\`\`\`\n`)).toEqual([]);
    expect(liveAudienceDocErrors(dir, `Closed-won 45d (audseg_1), 1234 records.\n${canonical(filter)}\n`)).toEqual([]);
    expect(liveAudienceDocErrors(dir, `Closed-won 45d (audseg_1), version 1234.\n${canonical(filter)}\n`).join(" ")).toContain("its member count (1234,");
    expect(liveAudienceDocErrors(dir, `Closed-won 45d (audseg_1), 1234 records.\n${JSON.stringify(filter).replace("Equal", "NotEqual")}\n`).join(" ")).toContain("its filter");
    // ORCHID-733: the audience's own kind of record, or the plain number beside its name, also says what is counted.
    const counted = (text: string) => !liveAudienceDocErrors(dir, `${text}\n${canonical(filter)}\naudseg_1 Closed-won 45d\n`).join(" ").includes("its member count");
    for (const text of ["Runs on 1,234 companies.", "Closed-won 45d (audseg_1): 1,234", "| Closed-won 45d | audseg_1 | 1234 |", "**Closed-won 45d** has 1,234 today."]) expect({ text, ok: counted(text) }).toEqual({ text, ok: true });
    for (const text of ["Closed-won 45d (audseg_1): 1,235 companies", "1,234 people", "Closed-won 45d runs 1,234 per week", "Closed-won 45d: 1,234%", "Closed-won 45d: 1,234,567", "Version 1234 of Closed-won 45d"]) expect({ text, ok: counted(text) }).toEqual({ text, ok: false });
    // A Gate B read is not what Document is held to.
    writeFileSync(join(dir, LIVE_AUDIENCE_FILE), readFileSync(join(dir, LIVE_AUDIENCE_FILE), "utf8").replace('"at":"document"', '"at":"gate_b"'));
    expect(liveAudienceDocErrors(dir, "nothing")).toEqual([]);
  });
});
