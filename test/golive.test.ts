import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { snapshotOf } from "../src/core/checks.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { approvalPath, gateHash, isGateApproved, reopenGate, reviewGate } from "../src/core/gates.ts";
import { firstLiveCheck, neverTurnsOn, RUN_MODE_REPLAN } from "../src/core/gate-steps.ts";
import { type DoorSwitch, type DraftView, checkedPlanTriggers, editDoor, goLiveClaims, nodeFacts, parseGoLive, resolve, runModeErrors, signedTriggerNames, stepsBefore } from "../src/core/golive.ts";
import { gateReplan, inFlightReplans } from "../src/core/gate-replan.ts";
import { declaredWriteSwitches } from "../src/core/standard-constraints.ts";
import { signRecord } from "../src/core/integrity.ts";
import { liveSteps } from "../src/core/made-guard.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, playDir, type PlayRef, readEvents, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateBlock, inShort } from "../src/core/gate-block.ts";
import { gateBLines, gateBReport, gateReviewLines } from "../src/core/review.ts";
import { validateStage } from "../src/core/validate.ts";
import { systemClock } from "../src/core/wait-out.ts";
import { SCRIPTED_DIR, ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { agreeing, decideConfirmed as decideGate, approveShown, callRecord, decideShown, type TempFactory, tempFactory, planRow } from "./helpers.ts";

let t: TempFactory;
const realExec = ClayTwin.prototype.exec;
afterEach(() => {
  ClayTwin.prototype.exec = realExec;
  t?.cleanup();
});

const scripted = new ScriptedRunner("lookalikes");

/** The edit that opens the sample draft's live-run gate: Build is refused without it. */
const LIVE_EDIT = '- node "Play settings" mergeInputMappingConfig.run_mode.candidates.0.value: "test" → "live"\n';
/** The go-live edits the tests' plans declare: a node value, a batch size and a schedule window on the trigger, and the run mode. */
const SCHEDULE = { recurrenceType: "simple", value: { periodUnit: "daily", startDate: "2026-12-05T09:00:00Z", timezone: "America/New_York", endDate: "2027-01-31" } };
const GOLIVE = [
  "# Go-live",
  "",
  "The draft is tested at 25 lookalikes per account, unbatched and unscheduled. It goes live at 50, batched and daily.",
  "",
  '- node "Find similar companies" tools.0.inputMappingConfig.limit.value: 25 → 50',
  '- trigger audience_scheduled batchProcessing: null -> {"batchSize": 50}',
  `- trigger audience_scheduled scheduleConfig: null → ${JSON.stringify(SCHEDULE)}`,
  LIVE_EDIT,
].join("\n");

function runner(over: Partial<Record<string, (ctx: StageContext) => Promise<void>>> = {}): Runner {
  return {
    name: "golive",
    runStage: async (ctx) => {
      const r = await scripted.runStage(ctx);
      await over[ctx.stage]?.(ctx);
      return r;
    },
  };
}

/** `gets`: the steps Build will add that the plan says who gets what of. */
async function toGateA(golive: string | null = GOLIVE, gets: Record<string, string> = {}) {
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-01" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  const play = await advance(t.f, ref, { runner: runner({ plan: async (ctx) => {
    if (golive !== null) writeFileSync(join(ctx.dir, "golive.md"), golive);
    for (const [name, who] of Object.entries(gets)) planRow(ctx.dir, name, who);
  } }) });
  return { ref, play };
}

type Builds = ((ctx: StageContext) => Promise<void>) & { gets?: Record<string, string> };
async function toGateB(golive = GOLIVE, build?: Builds) {
  const { ref } = await toGateA(golive.includes(LIVE_EDIT) ? golive : golive + LIVE_EDIT, build?.gets);
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
  const play = await advance(t.f, ref, { runner: build ? runner({ build }) : scripted, maxSteps: 20 });
  expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
  return { ref, play, snap: snapshotOf(t.f, ref)! };
}

/** What `gw show` prints, read by a process of its own. */
const shownBy = (ref: PlayRef): string => {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "show", `${ref.client}/${ref.id}`], { env: { ...process.env, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1", HOME: t.f.root, NO_COLOR: "1", COLUMNS: "200" } });
  return r.stdout.toString().replace(/\s+/g, " ");
};
const approveB = (ref: PlayRef, agreed?: string) => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data", ackNoStandards: true, agreed });

const read = (ref: PlayRef, args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", play: ref, mode: "twin" }).json as Record<string, any>;
const buildEdit = (ref: PlayRef, args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage: "build", play: ref, mode: "twin" });
const nodeNamed = (ref: PlayRef, wf: string, name: string) => (read(ref, ["workflows", "graph", "get", wf, "--mode", "full"]).nodes as Array<Record<string, any>>).find((n) => n.name === name)!;
const limitOf = (ref: PlayRef, wf: string) => nodeNamed(ref, wf, "Find similar companies").tools[0].inputMappingConfig.limit.value;
const triggerOf = (ref: PlayRef, snap: { triggerSettings?: Record<string, unknown> }) => read(ref, ["workflows", "triggers", "get", Object.keys(snap.triggerSettings!)[0]!]);
const publishedId = (ref: PlayRef, wf: string) => read(ref, ["workflows", "get", wf]).publishedSnapshotId as string | null;
const goLiveCalls = () =>
  readFileSync(join(t.f.root, "clients/acme/ledger.jsonl"), "utf8").trim().split("\n").filter(callRecord).map((l) => JSON.parse(l) as { stage: string; args: string[]; exitCode: number })
    .filter((e) => e.stage === "publish" && (e.args.join(" ").startsWith("workflows nodes update") || e.args.join(" ").startsWith("workflows triggers update")));

describe("golive.md is a list of edits Publish can apply (ORCHID-298)", () => {
  test("node and trigger edits parse with JSON values; prose without an arrow is ignored", () => {
    const { edits, errors } = parseGoLive(GOLIVE);
    expect(errors).toEqual([]);
    expect(edits.map((e) => [e.target, e.path.join("."), e.from, e.to])).toEqual([
      [{ kind: "node", name: "Find similar companies" }, "tools.0.inputMappingConfig.limit.value", 25, 50],
      [{ kind: "trigger", triggerType: "audience_scheduled" }, "batchProcessing", null, { batchSize: 50 }],
      [{ kind: "trigger", triggerType: "audience_scheduled" }, "scheduleConfig", null, SCHEDULE],
      [{ kind: "node", name: "Play settings" }, "mergeInputMappingConfig.run_mode.candidates.0.value", "test", "live"],
    ]);
  });

  test("an arrow line that isn't an edit, a non-JSON value, a forbidden key, a no-op and an overlap are each refused", () => {
    const errors = (text: string) => parseGoLive(text).errors.join(" | ");
    expect(errors("- Find similar companies: description → 'production'\n")).toMatch(/line 1 has an arrow but is not an edit/);
    expect(errors('- node "Mode" run_mode: test → production\n')).toMatch(/must be JSON values/);
    expect(errors('- node "Send" incomingEdges: [] → [{"sourceNode":"x"}]\n')).toMatch(/incomingEdges is not a go-live change/);
    expect(errors('- trigger webhook status: "draft" → "live"\n')).toMatch(/status is not a go-live change/);
    expect(errors('- node "Mode" run_mode: "test" → "test"\n')).toMatch(/same value/);
    expect(errors('- node "Mode" a: {"b":1} → {"b":2}\n- node "Mode" a.b: 1 → 2\n')).toMatch(/lines 1 and 2 edit the same value/);
    expect(errors("# Go-live\n\nNothing to change.\n")).toMatch(/names no edit/);
    // The planner can't delete the file, so it can say there is nothing.
    for (const none of ["none\n", "None", "# Go-live\n\nNone.\n"]) expect(parseGoLive(none)).toEqual({ edits: [], errors: [] });
    // Only in so many words: what gw can't read is never taken for nothing to change.
    for (const text of ["", "# Go-live\n", "none of the triggers change\n", "- 実行 → 本番\n", "実行を本番に\n", '### node "Gate" a.b: "test" → "live"\n', '### node "Gate" a.b: "test" → "live"\nnone\n', "# Switch the model to live\n\nNone\n"]) expect(errors(text)).not.toBe("");
  });

  test("a trigger edit can name one of two triggers of the same type, and the engine checks the name (ORCHID-431)", () => {
    const named = parseGoLive('- trigger audience_segment "new-customers" batchProcessing: null → {"batchSize": 50}\n');
    expect(named.errors).toEqual([]);
    expect(named.edits[0]!.target).toEqual({ kind: "trigger", triggerType: "audience_segment", name: "new-customers" });
    const view: DraftView = { nodes: [], triggers: [
      { id: "trg_a", triggerType: "audience_segment", settings: { triggerType: "audience_segment", batchProcessing: null } },
      { id: "trg_b", triggerType: "audience_segment", settings: { triggerType: "audience_segment", batchProcessing: null } },
      { id: "trg_c", triggerType: "webhook", settings: { triggerType: "webhook" } },
    ] };
    const names = new Map([["closed-won", "trg_a"], ["new-customers", "trg_b"]]);
    const resolved = resolve(view, named.edits, names) as Array<{ id: string }>;
    expect(resolved[0]!.id).toBe("trg_b");
    const unnamed = parseGoLive('- trigger audience_segment batchProcessing: null → {"batchSize": 50}\n');
    expect((resolve(view, unnamed.edits, names) as string[])[0]).toContain("the draft has 2 (trg_a, trg_b)");
    expect((resolve(view, named.edits, new Map([["closed-won", "trg_a"]])) as string[])[0]).toContain("records no trigger with that name");
    expect((resolve(view, named.edits, new Map([["new-customers", "trg_c"]])) as string[])[0]).toContain("a webhook");
  });

  test("Plan accepts a named go-live edit with two same-type triggers, and refuses an unnamed one", () => {
    t = tempFactory();
    const dir = join(t.f.root, "play");
    mkdirSync(dir, { recursive: true });
    for (const f of ["plan.md", "workflow.mmd"]) writeFileSync(join(dir, f), readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", f), "utf8"));
    const prereqs = JSON.parse(readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "prereqs.json"), "utf8"));
    prereqs.triggers = [
      { name: "closed-won", need: "on-membership", type: "audience_segment", recordOrigin: "record" },
      { name: "new-customers", need: "on-membership", type: "audience_segment", recordOrigin: "record" },
    ];
    writeFileSync(join(dir, "prereqs.json"), JSON.stringify(prereqs));
    writeFileSync(join(dir, "contract.json"), readFileSync(join(SCRIPTED_DIR, "lookalikes", "spec", "contract.json"), "utf8"));
    writeFileSync(join(dir, "golive.md"), '- trigger audience_segment "new-customers" batchProcessing: null → {"batchSize": 50}\n');
    expect(validateStage("plan", dir, t.f.config)).toEqual([]);
    writeFileSync(join(dir, "golive.md"), '- trigger audience_segment batchProcessing: null → {"batchSize": 50}\n');
    const errors = validateStage("plan", dir, t.f.config).join(" ");
    expect(errors).toContain('but the plan declares 2 ("closed-won", "new-customers")');
    expect(errors).toContain("name the one it edits");
  });

  test("a named edit resolves only through the engine-signed snapshot, never build.json (Pullfrog security finding)", () => {
    const view: DraftView = { nodes: [], triggers: [
      { id: "trg_a", triggerType: "audience_segment", settings: { triggerType: "audience_segment" } },
      { id: "trg_b", triggerType: "audience_segment", settings: { triggerType: "audience_segment" } },
    ] };
    const edit = parseGoLive('- trigger audience_segment "new-customers" batchProcessing: null → {"batchSize": 50}\n').edits;
    const signed = { workflowId: "wf", snapshotId: "snap", takenAt: "x", estimatedCredits: null, triggerSettings: {}, planTriggers: { trg_b: "new-customers" } };
    const names = signedTriggerNames(signed);
    expect(names.get("new-customers")).toBe("trg_b");
    expect((resolve(view, edit, names) as Array<{ id: string }>)[0]!.id).toBe("trg_b");
    // No signed record: refuse, never fall back to an unsigned map.
    expect(signedTriggerNames({ ...signed, planTriggers: undefined }).size).toBe(0);
    expect((resolve(view, edit, new Map()) as string[])[0]).toContain("build.json records no trigger with that name");
  });

  test("Build's name → id map is checked against the plan type and the draft before it is signed", () => {
    const plan = [{ name: "new-customers", type: "audience_segment" }];
    const draft = [{ id: "trg_a", triggerType: "audience_segment" }, { id: "trg_b", triggerType: "webhook" }];
    expect(checkedPlanTriggers(new Map([["new-customers", "trg_b"]]), plan, draft).errors[0]).toContain("but the plan declares");
    expect(checkedPlanTriggers(new Map([["typo", "trg_a"]]), plan, draft).errors[0]).toContain("not a plan trigger");
    expect(checkedPlanTriggers(new Map([["new-customers", "trg_x"]]), plan, draft).errors[0]).toContain("not a trigger in this draft");
    expect(checkedPlanTriggers(new Map([["new-customers", "trg_a"]]), plan, draft)).toEqual({ planTriggers: { trg_a: "new-customers" }, errors: [] });
  });

  test("Plan fails on a golive.md Publish couldn't apply, naming the line", async () => {
    t = tempFactory();
    const { play } = await toGateA("- Find similar companies: limit 25 → 50\n");
    expect(play.stage).toBe("plan");
    expect(play.attempts.filter((a) => a.stage === "plan").at(-1)?.errors.join(" ")).toContain("golive.md line 1 has an arrow but is not an edit");
  }, 60_000);
});

// v0.20.1 told Plan to set the run mode "to production", while Build's live-run check asks for "live". Such a workflow
// publishes, every write behind the check stays off for good, and nothing fails.
describe("the run mode goes live as the value its check asks for (ORCHID-744)", () => {
  const PRODUCTION = LIVE_EDIT.replace('"live"', '"production"');
  const GATE = "25. Conditional (rules): `Mode gate`; inputs: `$.run_mode`. `live` → `Write status`; default → `End run`.";
  const set = (path: string, to: string, from = '"test"') => `- node "S" ${path}: ${from} → ${to}\n`;
  const errors = (golive: string, plan = GATE) => {
    const parsed = parseGoLive(golive);
    expect(parsed.errors).toEqual([]);
    return runModeErrors(parsed.edits, plan);
  };
  const MERGE = "mergeInputMappingConfig.run_mode.candidates.0.value";
  const lit = (v: string) => `{"type":"static","value":"${v}"}`;

  test.each([
    ["production", set(MERGE, '"production"')],
    ["another case, which Clay doesn't take for the same word", set(MERGE, '"Live"')],
    ["a value that isn't text", set(MERGE, "true")],
    ["the whole candidate", set("mergeInputMappingConfig.run_mode.candidates.0", lit("prod"), lit("test"))],
    ["the whole list of candidates", set("mergeInputMappingConfig.run_mode.candidates", `[${lit("production")}]`, `[${lit("test")}]`)],
    ["the settings around it", set("mergeInputMappingConfig", `{"runMode":{"type":"coalesce","candidates":[${lit("production")}]}}`, "{}")],
    ["the path v0.20.1's instructions gave", set("tools.0.inputMappingConfig.run_mode.value", '"production"')],
  ])("refused: %s", (_, golive) => {
    expect(errors(golive)).toEqual([expect.stringMatching(/^golive\.md line 1 sets the run mode to .+ at go-live, but the live-run check asks for "live", so the steps behind it would never run/)]);
  });

  test.each([
    ["live", LIVE_EDIT],
    ["the whole candidate", set("mergeInputMappingConfig.run_mode.candidates.0", lit("live"), lit("test"))],
    ["an edit of something else", set("tools.0.inputMappingConfig.environment.value", '"production"')],
    ["a gate's own rule", set("rulesConditionalConfig.rules.0.condition.items.0.value", '"live"', '"off"')],
    // A function may have a run_mode of its own: the plan's check is opened by the other edit.
    ["a called function's own input, beside the edit that opens the check", LIVE_EDIT + set("tools.0.inputMappingConfig.run_mode.value", '"production"')],
  ])("accepted: %s", (_, golive) => expect(errors(golive)).toEqual([]));

  test("a called function's own input, in a plan with no live-run check", () => {
    expect(errors(set("tools.0.inputMappingConfig.run_mode.value", '"production"'), "4. Tool (clay_function): `Push`; inputs: `$.run_mode`")).toEqual([]);
  });

  test("a check that tests for production is refused in plan.md, and prose about production isn't", () => {
    for (const gate of [GATE.replace("`live`", "`production`"), "| Mode gate | conditional | run_mode Equal `production` |"]) {
      expect(errors(LIVE_EDIT, gate)).toEqual([expect.stringContaining('plan.md line 1 has the live-run check test the run mode for "production"')]);
    }
    expect(errors(LIVE_EDIT, `${GATE}\nThe rule for the run mode is production after go-live.\n- The conditional split sends production accounts to AEs.`)).toEqual([]);
  });

  test.each([
    ["a tier called production", "| Mode gate | conditional | run_mode Equal `live`; tier `production` → AEs |"],
    ["the same without marks around live", "25. Conditional (rules): `Mode gate`; run_mode Equal live; tier `production` → AEs"],
    ["the tier first", '- conditional: tier `production` → AEs; run_mode Equal "live" → `Write status`'],
    ["live by its arrow", `${GATE} Tier \`production\` → AEs.`],
  ])("a correct check stays accepted beside %s", (_, line) => expect(errors(LIVE_EDIT, line)).toEqual([]));

  test("a plan that says production in both places is told the true reason", () => {
    const both = errors(PRODUCTION, GATE.replace("`live`", "`production`"));
    const reason = 'Greenware uses "live" as the one name for it, so use "live" in both golive.md and the check';
    expect(both).toEqual([`golive.md line 1 sets the run mode to "production" at go-live. ${reason}`, `plan.md line 1 has the live-run check test the run mode for "production". ${reason}`]);
    // Beside a check for "live", the other steps would really stay off.
    expect(errors(PRODUCTION, `${GATE}\n${GATE.replace("`live`", "`production`")}`)[0]).toContain('but the live-run check asks for "live"');
  });

  test("a check for production is refused beside another field called live", () => {
    expect(errors(LIVE_EDIT, "| Mode gate | conditional | run_mode Equal `production`; tier `live` → AEs |")).toHaveLength(1);
  });

  test("Plan is refused, retries with the error, and passes once it says live", async () => {
    t = tempFactory();
    let tries = 0;
    const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-01" });
    await advance(t.f, ref, { runner: scripted });
    acceptAllDefaults(t.f, ref);
    const play = await advance(t.f, ref, { runner: runner({ plan: async (ctx) => writeFileSync(join(ctx.dir, "golive.md"), tries++ ? LIVE_EDIT : PRODUCTION) }) });
    expect(play).toMatchObject({ stage: "gate_a", status: "gate" });
    expect(play.attempts.filter((a) => a.stage === "plan").map((a) => [a.outcome, a.errors.join()])).toEqual([["flawed", expect.stringContaining('sets the run mode to "production"')], ["success", ""]]);
  }, 60_000);

  describe("a play v0.20.1 planned with production", () => {
    test("at Gate A: approving is refused, and gw recheck lists it with the replan command", async () => {
      t = tempFactory();
      const { ref } = await toGateA();
      writeFileSync(join(playDir(t.f, ref), "golive.md"), PRODUCTION);
      expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" })).toThrow(/Cannot approve the plan: golive\.md line 1 sets the run mode to "production"/);
      expect(gateReplan(t.f, loadPlay(t.f, ref))).toMatchObject({ gate: "A", to: "plan", command: expect.stringContaining("gw reject acme/lookalikes-01 --gate A --to plan") });
      expect(JSON.stringify(inFlightReplans(t.f, [loadPlay(t.f, ref)]))).toContain("lookalikes-01");
    }, 60_000);

    test("past Gate A: Build finds it, and the play goes back to Plan by itself", async () => {
      t = tempFactory();
      const { ref } = await toGateA(LIVE_EDIT);
      decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
      // Signed over that plan, as v0.20.1 did.
      writeFileSync(join(playDir(t.f, ref), "golive.md"), PRODUCTION);
      const { mac: _, ...approval } = JSON.parse(readFileSync(approvalPath(t.f, ref, "A"), "utf8"));
      writeFileSync(approvalPath(t.f, ref, "A"), JSON.stringify(signRecord(t.f.root, { ...approval, artifactHash: gateHash(t.f, ref, "A") })));
      const play = await advance(t.f, ref, { runner: scripted, maxSteps: 1 });
      expect(play).toMatchObject({ stage: "plan", status: "ready" });
      expect(play.replanned?.errors.join(" ")).toMatch(/would never run live: golive\.md sets run_mode to "production", and "[^"]+" asks for "live"\. .*gw reopen acme\/lookalikes-01 --gate A --comment "have golive\.md set run_mode to live"/);
    }, 60_000);

    test("at Gate B: approving is refused, naming the steps that would never run, and so is the next step", async () => {
      t = tempFactory();
      const { ref } = await toGateB(LIVE_EDIT);
      writeFileSync(join(playDir(t.f, ref), "golive.md"), PRODUCTION);
      // The file changed under the gate, so the first yes only shows the review again.
      expect(() => approveB(ref)).toThrow(/Gate B: nothing was approved/);
      expect(() => approveB(ref)).toThrow(/Gate B: nothing was approved\. golive\.md line 1 sets the run mode to "production".* That is "[^"]+".*gw reject acme\/lookalikes-01 --gate B --to plan --comment "set the run mode to live at go-live in the step the live-run checks read it from, and have each of them ask for live"/);
      expect(gateReplan(t.f, loadPlay(t.f, ref))).toMatchObject({ gate: "B", to: "plan" });
      expect(isGateApproved(t.f, ref, "B")).toBe(false);
    }, 60_000);

    /** Approved at both gates over that plan by a gw that checked nothing and kept no reading of the draft. Null: a plan with no golive.md. */
    const approvedByOldGw = async (golive: string | null = PRODUCTION, build?: Builds) => {
      t = tempFactory();
      const { ref, snap } = await toGateB(LIVE_EDIT, build);
      approveB(ref);
      if (golive === null) rmSync(join(playDir(t.f, ref), "golive.md"));
      else writeFileSync(join(playDir(t.f, ref), "golive.md"), golive);
      for (const gate of ["A", "B"] as const) {
        const { mac: _, ...approval } = JSON.parse(readFileSync(approvalPath(t.f, ref, gate), "utf8"));
        writeFileSync(approvalPath(t.f, ref, gate), JSON.stringify(signRecord(t.f.root, { ...approval, artifactHash: gateHash(t.f, ref, gate) })));
      }
      rmSync(join(playDir(t.f, ref), ".greenware", "gate-review.json"), { force: true });
      expect(isGateApproved(t.f, ref, "B")).toBe(true);
      return { ref, snap };
    };
    const REOPEN = `gw reopen acme/lookalikes-01 --gate A --comment "${RUN_MODE_REPLAN}"`;

    test("past Gate B: Publish changes and sends nothing, and its command has the play planned again", async () => {
      const { ref, snap } = await approvedByOldGw();
      const play = await advance(t.f, ref, { runner: scripted, maxSteps: 1 });
      expect(play).toMatchObject({ stage: "publish", status: "blocked" });
      expect(play.statusMessage).toMatch(/^Publish: golive\.md line 1 sets the run mode to "production".* That is "[^"]+".*\. gw published nothing now\. /);
      expect(play.statusMessage).toEndWith(`Have it planned again: ${REOPEN}`);
      expect(publishedId(ref, snap.workflowId)).toBeNull();
      expect(goLiveCalls()).toEqual([]);
      expect(nextStep(t.f, play).command).toBe(REOPEN);
      reopenGate(t.f, ref, { gate: "A", comment: RUN_MODE_REPLAN });
      expect(loadPlay(t.f, ref)).toMatchObject({ stage: "plan", status: "ready" });
    }, 60_000);

    test("past Gate B, while Clay doesn't show the draft: nothing is published either", async () => {
      const { ref, snap } = await approvedByOldGw();
      ClayTwin.prototype.exec = function (args, cwd, scenario) {
        return args.slice(0, 3).join(" ") === "workflows graph get" ? { exitCode: 6, stdout: "", stderr: '{"error":{"code":"not_found","message":"No workflow"}}' } : realExec.call(this, args, cwd, scenario);
      };
      const play = await advance(t.f, ref, { runner: scripted, maxSteps: 1 });
      expect(play).toMatchObject({ stage: "publish", status: "blocked" });
      expect(play.statusMessage).toContain("Clay didn't show the draft, so gw can't tell which steps those are. gw published nothing now. Clay shows no version live. gw retry acme/lookalikes-01 reads it again");
      expect(play.statusMessage).toEndWith(REOPEN);
      expect(nextStep(t.f, play).command).toBe("gw retry acme/lookalikes-01");
      expect(goLiveCalls()).toEqual([]);
      ClayTwin.prototype.exec = realExec;
      expect(publishedId(ref, snap.workflowId)).toBeNull();
    }, 60_000);

    const SHUT = ["skipped:below_fit", "held:pending_ae_review"].map((x) => `"Write to Audiences: ${x}" writes or sends, and would stay off after go-live: run_mode is "test" and "Live ledger? ${x}" asks for "live", and golive.md doesn't change that`).join(". ");
    const next = (ref: PlayRef) => advance(t.f, ref, { runner: scripted, maxSteps: 1 });
    const BATCH = '- trigger audience_scheduled batchProcessing: null → {"batchSize": 50}\n';

    test.each([["with no golive.md", null], ["whose golive.md changes something else", BATCH]])("past Gate B %s: Publish reads the draft and refuses the steps that would stay off", async (_, golive) => {
      const { ref, snap } = await approvedByOldGw(golive);
      const play = await next(ref);
      expect(play).toMatchObject({ stage: "publish", status: "blocked" });
      expect(play.statusMessage).toBe(`Publish: ${SHUT}. gw published nothing now. Clay shows no version live. Have it planned again: ${REOPEN}`);
      expect(nextStep(t.f, play).command).toBe(REOPEN);
      expect(publishedId(ref, snap.workflowId)).toBeNull();
      expect(goLiveCalls()).toEqual([]);
    }, 60_000);

    test("at Gate B with no golive.md: approving is refused the same way, so nobody approves what Publish won't take", async () => {
      t = tempFactory();
      const { ref } = await toGateB(LIVE_EDIT);
      rmSync(join(playDir(t.f, ref), "golive.md"));
      expect(() => approveB(ref)).toThrow(/Gate B: nothing was approved/); // the review changed
      expect(() => approveB(ref)).toThrow(`Gate B: nothing was approved. ${SHUT}. Reject to Plan so it is rewritten: gw reject acme/lookalikes-01 --gate B --to plan --comment "${RUN_MODE_REPLAN}"`);
      expect(gateReplan(t.f, loadPlay(t.f, ref))).toMatchObject({ gate: "B", to: "plan", checks: [SHUT] });
    }, 60_000);

    test.each(["Gate B", "Publish"])("a run mode that never goes live, refused at %s: the command it prints, followed, gets the play published", async (where) => {
      let ref: PlayRef;
      if (where === "Publish") {
        ({ ref } = await approvedByOldGw(null));
        const command = nextStep(t.f, await next(ref)).command!;
        reopenGate(t.f, ref, { gate: "A", comment: /--comment "([^"]+)"$/.exec(command)![1]! });
      } else {
        t = tempFactory();
        ({ ref } = await toGateB(LIVE_EDIT));
        rmSync(join(playDir(t.f, ref), "golive.md"));
        expect(() => approveB(ref)).toThrow(/Gate B: nothing was approved/); // the review changed
        const said = (() => { try { approveB(ref); } catch (e) { return (e as Error).message; } })()!;
        decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "plan", comment: /--gate B --to plan --comment "([^"]+)"$/.exec(said)![1]! });
      }
      const plans = runner({ plan: async (ctx) => writeFileSync(join(ctx.dir, "golive.md"), LIVE_EDIT) });
      expect(await advance(t.f, ref, { runner: plans })).toMatchObject({ stage: "gate_a", status: "gate" });
      decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
      expect(await advance(t.f, ref, { runner: plans })).toMatchObject({ stage: "gate_b", status: "gate" });
      approveB(ref);
      const done = await advance(t.f, ref, { runner: plans });
      expect(done).toMatchObject({ stage: "document", status: "done" });
      expect(done.liveNotes).toBeUndefined();
    }, 60_000);

    /** Build adds a switch step, a check on it and a step behind that check. */
    const behindSwitch = (input: string, step: object = TASK, held: unknown = "off", wanted: unknown = "on", byDefault = false): Builds => Object.assign(async (ctx: StageContext) => {
      const file = join(ctx.dir, "build.json");
      const b = JSON.parse(readFileSync(file, "utf8"));
      const add = (name: string, body: { nodeType: string }, from: object) => {
        const made = buildEdit(ctx.play, ["workflows", "nodes", "create", b.workflowId, "--input", JSON.stringify({ name, ...body, incomingEdges: [from] })]);
        const id = (made.json as { nodeId: string }).nodeId;
        b.nodes.push({ id, name, nodeType: body.nodeType });
        b.planDeltas.push({ kind: "node-added", node: name, reason: "the test adds it" });
        return id;
      };
      const settings = add("Switches", { nodeType: "merge", mergeInputMappingConfig: { [input]: { type: "static", value: held } } } as { nodeType: string }, { sourceNode: b.nodes[0].id });
      const check = add("Is it on?", { nodeType: "conditional", conditionalMode: "rules", inputSchema: { type: "object", properties: { [input]: { type: typeof held, sourceNodeId: settings, sourcePath: `$.${input}` } } }, rulesConditionalConfig: { rules: [{ id: "on", name: "on", condition: { type: "BinOp", dataPath: [input], ...(wanted === true ? { operator: "True" } : { operator: "Equal", value: byDefault ? held : wanted }) } }] } } as { nodeType: string }, { sourceNode: settings });
      const [rule, otherwise] = [{ sourceNode: check, ruleId: "on" }, { sourceNode: check, isDefaultRoute: true }];
      add("Tell the account owner", step as { nodeType: string }, byDefault ? otherwise : rule);
      add("Nothing to do", { nodeType: "code", code: "def handler(context):\n    return {}\n" } as { nodeType: string }, byDefault ? rule : otherwise);
      writeFileSync(file, JSON.stringify(b));
    }, { gets: { "Tell the account owner": step === TASK ? "a Clay user" : JSON.stringify(step).includes("mcpServers") ? "a system: Notion" : "nobody" } });
    const TASK = { nodeType: "tool", repTask: { title: "Call the champion" } };
    const ops = (ref: PlayRef) => readFileSync(join(playDir(t.f, ref), "ops.md"), "utf8");
    const gateLines = (ref: PlayRef) => gateReviewLines(t.f, loadPlay(t.f, ref), "B");
    /** The lines Gate B marks, in its order, as they were written. */
    const heavy = (lines: ReturnType<typeof gateLines>) => lines.filter((l) => l.tone === "warn" || l.tone === "bad").map((l) => l.text.replace(/^ *(?:! )?/, ""));
    const marked = (ref: PlayRef) => heavy(gateLines(ref));
    /** The same from what goes live on: what differs from the plan and what the tests prove come before that. */
    const notes = (ref: PlayRef) => { const lines = gateLines(ref); return heavy(lines.slice(lines.findIndex((l) => l.text === "WHEN YOU APPROVE, THIS GOES LIVE"))); };
    /** The one planned step of the sample that Build leaves out and that reaches a person. The step added here is in the plan. */
    const FIRST = `Not built, though you approved it: "Rep task: seed AE". The plan's words: "Rep task to seed AE". Build says: "deferred to the approval re-entry workflow (agreed at Gate A)"`;
    /** What stands beside the approve prompt. */
    const byThePrompt = (ref: PlayRef) => inShort(gateBlock(t.f, loadPlay(t.f, ref), "B"));
    const signed = (ref: PlayRef) => JSON.parse(readFileSync(approvalPath(t.f, ref, "B"), "utf8"));
    /** The approval as if Gate B had shown these steps as staying off. Undefined: as an older gw signed it. */
    const shownOff = (ref: PlayRef, staysOff?: object[]) => {
      const { mac: _, staysOff: __, ...approval } = signed(ref);
      writeFileSync(approvalPath(t.f, ref, "B"), JSON.stringify(signRecord(t.f.root, { ...approval, ...(staysOff ? { staysOff } : {}) })));
      expect(isGateApproved(t.f, ref, "B")).toBe(true);
    };
    const off = (input: string, held: string, wanted: string) => ({
      atGate: `"Tell the account owner" stays off after publishing: \`${input}\` is "${held}" and the step needs "${wanted}". To turn it on later, in Clay set \`${input}\` to "${wanted}" in "Switches", then publish there.`,
      live: `"Tell the account owner" stays off: \`${input}\` is "${held}" and the step needs "${wanted}". To turn it on later, in Clay set \`${input}\` to "${wanted}" in "Switches", then publish there.`,
    });

    // The plans call these "live sends", "a pilot that only logs", "Phase 2 (later)": nothing depends on their words.
    test.each([
      ["live_sends", "off", "on", ""],
      ["go_live", "off", "on", ""],
      ["send_mode", "draft", "send", ""],
      ["outreach_enabled", "off", "on", ""],
      ["pilot_mode", "on", "off", ""],
      ["phase_2_enabled", "off", "on", ""],
      ["segment", "smb", "enterprise", ""],
      // Not even one that asks for the word "live": golive.md sets the run mode, and a person turns this on.
      ["outreach", "off", "live", ""],
      ["campaign_status", "paused", "live", ""],
      // golive.md turns it, but to a word the check doesn't ask for.
      ["kill_switch", "enabled", "on", '- node "Switches" mergeInputMappingConfig.kill_switch.value: "off" → "enabled"\n'],
    ])("a step waits for %s: Gate B shows it first, the approval records it, and it is published and still told", async (input, held, wanted, edit) => {
      t = tempFactory();
      const { ref, play: atB, snap } = await toGateB(LIVE_EDIT + edit, behindSwitch(input, TASK, edit ? "off" : held, wanted));
      expect(atB.attempts.filter((a) => a.stage === "build").map((a) => a.outcome)).toEqual(["success"]);
      const said = off(input, held, wanted);
      // What was planned and isn't built comes first. That the step stays off opens what goes live, and the list of steps no test proved doesn't mark it again.
      expect([marked(ref)[0], notes(ref)[0]]).toEqual([FIRST, said.atGate]);
      expect(marked(ref).filter((l) => l.startsWith('"Tell the account owner"'))).toEqual([said.atGate]);
      expect(byThePrompt(ref).problem?.first).toBe(FIRST);
      expect(byThePrompt(ref).does ?? "").not.toContain("Tell the account owner");
      expect(gateReplan(t.f, atB)).toBeNull();
      approveB(ref);
      expect(signed(ref).staysOff).toEqual([{ id: expect.any(String), name: "Tell the account owner", why: `\`${input}\` is "${held}" and the step needs "${wanted}"` }]);
      const play = await advance(t.f, ref, { runner: scripted });
      expect(play).toMatchObject({ stage: "document", status: "done", liveNotes: { lines: [said.live] } });
      expect(play.liveNotes?.wrong).toBeUndefined();
      expect(publishedId(ref, snap.workflowId)).not.toBeNull();
      expect(ops(ref)).toContain(`## Not all of it runs\n\n- ${said.live}\n`);
      expect(nextStep(t.f, play).reason).toContain("read which steps stay off");
      if (input === "live_sends") expect(shownBy(ref)).toContain(said.live);
    }, 60_000);

    const LATER = "publish there.";
    describe.each([
      ["a true/false go_live", behindSwitch("go_live", TASK, false, true), '`go_live` is false and the step needs true. To turn it on later, in Clay set `go_live` to true in "Switches", then ' + LATER],
      ['send_mode = "draft" with the step on the default route', behindSwitch("send_mode", TASK, "draft", "send", true), '`send_mode` is "draft" and the step needs anything but "draft". To turn it on later, in Clay set `send_mode` to anything but "draft" in "Switches", then ' + LATER],
      ['outreach = "off" that needs "live"', behindSwitch("outreach", TASK, "off", "live"), '`outreach` is "off" and the step needs "live". To turn it on later, in Clay set `outreach` to "live" in "Switches", then ' + LATER],
      ['campaign_status = "paused" that needs "live"', behindSwitch("campaign_status", TASK, "paused", "live"), '`campaign_status` is "paused" and the step needs "live". To turn it on later, in Clay set `campaign_status` to "live" in "Switches", then ' + LATER],
    ])("a play an older gw built with %s", (_, build, why) => {
      const line = `"Tell the account owner" stays off after publishing: ${why}`;
      /** What v0.20.1 kept of it: no reading of the draft, and no steps in the approval. */
      const oldGate = async () => {
        t = tempFactory();
        const { ref, play, snap } = await toGateB(LIVE_EDIT, build);
        rmSync(join(playDir(t.f, ref), ".greenware", "gate-review.json"), { force: true });
        // Its Build had no such check, and this one lets it pass too.
        expect(play.attempts.filter((a) => a.stage === "build").map((a) => a.outcome)).toEqual(["success"]);
        return { ref, snap };
      };
      const published = async (ref: PlayRef, workflowId: string) => {
        const play = await advance(t.f, ref, { runner: scripted });
        expect(play).toMatchObject({ stage: "document", status: "done", liveNotes: { lines: [line.replace(" after publishing", "")] } });
        expect(play.liveNotes?.wrong).toBeUndefined();
        expect(publishedId(ref, workflowId)).not.toBeNull();
      };

      test("waiting at Gate B: nothing asks for a new plan, the line comes first, and an approval publishes it", async () => {
        const { ref, snap } = await oldGate();
        expect(gateReplan(t.f, loadPlay(t.f, ref))).toBeNull();
        approveB(ref);
        expect(notes(ref)[0]).toBe(line);
        await published(ref, snap.workflowId);
      }, 60_000);

      test("already approved: it goes back to Gate B once, and the next approval publishes it", async () => {
        const { ref, snap } = await oldGate();
        approveB(ref);
        shownOff(ref);
        rmSync(join(playDir(t.f, ref), ".greenware", "gate-review.json"), { force: true });
        const back = await next(ref);
        expect(back).toMatchObject({ stage: "gate_b", status: "gate" });
        expect(back.statusMessage).toContain(line);
        expect(publishedId(ref, snap.workflowId)).toBeNull();
        approveB(ref);
        await published(ref, snap.workflowId);
      }, 60_000);
    });

    test("a check reads a run mode golive.md doesn't set: Build is told which step to read it from, and that passes", async () => {
      t = tempFactory();
      let tries = 0;
      const adds = behindSwitch("run_mode", TASK, "test", "live");
      const { ref, play } = await toGateB(LIVE_EDIT, Object.assign(async (ctx: StageContext) => {
        await adds(ctx);
        if (!tries++) return;
        const wf = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")).workflowId as string;
        const [check, settings] = [nodeNamed(ctx.play, wf, "Is it on?"), nodeNamed(ctx.play, wf, "Play settings")];
        const run_mode = { ...check.inputSchema.properties.run_mode, sourceNodeId: settings.id };
        expect(buildEdit(ctx.play, ["workflows", "nodes", "update", wf, check.id, "--input", JSON.stringify({ inputSchema: { ...check.inputSchema, properties: { run_mode } } })]).exitCode).toBe(0);
        buildEdit(ctx.play, ["workflows", "graph", "get", wf, "--mode", "full"]);
      }, { gets: adds.gets }));
      const builds = play.attempts.filter((a) => a.stage === "build");
      expect(builds.map((a) => a.outcome)).toEqual(["flawed", "success"]);
      expect(builds[0]!.errors.join()).toContain('"Tell the account owner": have "Is it on?" read run_mode from "Play settings", which golive.md changes from "test" to "live"');
      approveB(ref);
      expect(await advance(t.f, ref, { runner: scripted })).toMatchObject({ stage: "document", status: "done" });
    }, 60_000);

    test("an HTTP step whose body says it is a test: Gate B and ops.md say so, and golive.md may change it", async () => {
      t = tempFactory();
      const opens = '- node "Switches" mergeInputMappingConfig.run_mode.value: "test" → "live"\n';
      const { ref, snap } = await toGateB(LIVE_EDIT + opens, behindSwitch("run_mode", TASK, "test", "live"));
      const post = (body: string) => {
        const tools = [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "http-api-v2", inputMappingConfig: { method: { type: "static", value: "POST" }, url: { type: "static", value: "https://crm.acme.example/notes" }, body: { type: "static", value: body } } }];
        const { exitCode, stderr } = new ClayTwin(t.f.root).exec(["workflows", "nodes", "update", snap.workflowId, nodeNamed(ref, snap.workflowId, "Tell the account owner").id, "--input", JSON.stringify({ repTask: null, tools })], t.f.root)!;
        expect([exitCode, stderr]).toEqual([0, ""]);
        reviewGate(t.f, ref, "B");
        return [gateLines(ref).map((l) => l.text.trim()).find((l) => l.startsWith('"Tell the account owner": ')), firstLiveCheck(t.f, ref, "Clay", "runs").split("\n").find((l) => l.startsWith('- "Tell the account owner": '))];
      };
      const [gate, after] = post('{"mode":"test"}');
      expect(gate).toContain('Once live, it acts on real people. Its body says "mode": "test", so after go-live it may send only tests');
      expect(after).toEndWith('Its body says "mode": "test", so it may send only tests');
      // A note, not a refusal.
      expect(neverTurnsOn(t.f, loadPlay(t.f, ref))).toBeNull();
      const edits = parseGoLive(`${LIVE_EDIT + opens}- node "Tell the account owner" tools.0.inputMappingConfig.body.value: ${JSON.stringify('{"mode":"test"}')} → ${JSON.stringify('{"mode":"live"}')}\n`).edits;
      const facts = { switches: [], readOnly: [], client: "acme", play: ref.id, read: () => undefined };
      const graph = read(ref, ["workflows", "graph", "get", snap.workflowId, "--mode", "full"]);
      const step = (e: typeof edits) => liveSteps(graph, facts, e)!.find((x) => x.name === "Tell the account owner")!;
      expect([step(edits).live, step(edits).testBody, step(edits.slice(0, 2)).testBody]).toEqual([true, undefined, '"mode": "test"']);
      const live = post('{"mode":"live"}')[0];
      expect(live).toContain("Once live, it acts on real people");
      expect(live).not.toContain("Its body says");
    }, 60_000);

    test("a step for a run mode of its own, beside the live ones: Build passes, and no line says to change the mode", async () => {
      t = tempFactory();
      const { ref, play } = await toGateB(LIVE_EDIT, behindSwitch("run_mode", TASK, "test", "backfill"));
      expect(play.attempts.filter((a) => a.stage === "build").map((a) => a.outcome)).toEqual(["success"]);
      expect(notes(ref)[0]).toBe('"Tell the account owner" stays off after publishing: `run_mode` is "test" and the step needs "backfill". It runs only while `run_mode` is "backfill", and then the steps that need "live" don\'t.');
      approveB(ref);
      expect(await advance(t.f, ref, { runner: scripted })).toMatchObject({ status: "done" });
    }, 60_000);

    test("a function the play calls holds its own step off: Gate B, gw show and ops.md name that step", async () => {
      t = tempFactory();
      const twin = (args: string[]) => {
        const r = new ClayTwin(t.f.root).exec(args, t.f.root)!;
        if (r.exitCode) throw new Error(`${args.slice(0, 3).join(" ")}: ${r.stderr}`);
        return JSON.parse(r.stdout);
      };
      const { ref } = await toGateB(LIVE_EDIT, async (ctx) => {
        const fn = twin(["workflows", "create", "--name", "Tell the team"]).id as string;
        const add = (body: object) => twin(["workflows", "nodes", "create", fn, "--input", JSON.stringify(body)]).nodeId as string;
        const trigger = twin(["workflows", "triggers", "create", fn, "--input", JSON.stringify({ triggerType: "webhook" })]);
        const settings = add({ name: "Alert settings", nodeType: "merge", incomingEdges: [{ sourceNode: trigger.workflowNodeId }], mergeInputMappingConfig: { alerts: { type: "static", value: "off" } } });
        const check = add({ name: "Alerts on?", nodeType: "conditional", conditionalMode: "rules", incomingEdges: [{ sourceNode: settings }], inputSchema: { type: "object", properties: { alerts: { type: "string", sourceNodeId: settings, sourcePath: "$.alerts" } } }, rulesConditionalConfig: { rules: [{ id: "on", name: "on", condition: { type: "BinOp", dataPath: ["alerts"], operator: "Equal", value: "on" } }] } });
        add({ name: "Post the alert", ...TASK, incomingEdges: [{ sourceNode: check, ruleId: "on" }] });
        add({ name: "No alert", nodeType: "code", code: "def handler(context):\n    return {}\n", incomingEdges: [{ sourceNode: check, isDefaultRoute: true }] });
        twin(["workflows", "publish", fn, "--no-launch-sequences"]);
        const file = join(ctx.dir, "build.json");
        const b = JSON.parse(readFileSync(file, "utf8"));
        const id = (buildEdit(ctx.play, ["workflows", "nodes", "create", b.workflowId, "--input", JSON.stringify({ name: "Alert the team", nodeType: "subworkflow_call", subworkflowId: fn, incomingEdges: [{ sourceNode: b.nodes[0].id }] })]).json as { nodeId: string }).nodeId;
        b.nodes.push({ id, name: "Alert the team", nodeType: "subworkflow_call" });
        b.planDeltas.push({ kind: "node-added", node: "Alert the team", reason: "the test adds it" });
        writeFileSync(file, JSON.stringify(b));
      });
      const line = (when: string) => `"Post the alert", in the function "Alert the team" calls, stays off${when}: \`alerts\` is "off" and the step needs "on". To turn it on later, in Clay set \`alerts\` to "on" in "Alert settings" of the function "Alert the team" calls, then publish there.`;
      expect(notes(ref)[0]).toBe(line(" after publishing"));
      expect(marked(ref)[0]).toBe('Not in the plan you approved: "Alert the team". It calls a function with a step that may send or write: "Post the alert". Build says: "the test adds it"');
      expect(gateLines(ref).filter((l) => l.text.startsWith('  "Alert the team"'))).toEqual([]);
      // Nobody here made that function, so approving asks about its opt-out lists too.
      agreeing((agreed) => approveB(ref, agreed));
      expect(signed(ref).staysOff).toMatchObject([{ name: "Post the alert" }]);
      const play = await advance(t.f, ref, { runner: scripted });
      expect(play).toMatchObject({ status: "done", liveNotes: { lines: [line("")] } });
      expect(ops(ref)).toContain(line(""));
      expect(shownBy(ref)).toContain(line(""));
    }, 60_000);

    test("a function that only reads can't be read any more: that isn't a step that is newly off, so nobody is asked again", async () => {
      t = tempFactory();
      const lookup = { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "function:t_suppress", inputMappingConfig: { domain: { type: "static", value: "acme.example" } } }] };
      const { ref } = await toGateB(LIVE_EDIT, behindSwitch("live_sends", lookup));
      expect(gateLines(ref).filter((l) => l.text.includes("stays off after publishing"))).toEqual([]);
      approveB(ref);
      expect(signed(ref).staysOff).toEqual([]);
      injectFault(t.f.root, { command: "tables columns get", kind: "error", exitCode: 1, code: "server_error", message: "try later", times: 500 });
      expect(await advance(t.f, ref, { runner: scripted })).toMatchObject({ stage: "document", status: "done" });
    }, 60_000);

    test("a step Greenware can't judge stays off: Gate B, the approval and gw show name it the same way", async () => {
      t = tempFactory();
      const ask = { nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "use-ai", inputMappingConfig: { useCase: { type: "static", value: "decision" }, decisionConfig: { type: "static", value: "{}" }, prompt: { type: "static", value: "Is this a partner?" }, mcpServers: { type: "static", value: ["notion"] } } }] };
      const { ref } = await toGateB(LIVE_EDIT, behindSwitch("handoff_ready", ask));
      const said = off("handoff_ready", "off", "on");
      expect(notes(ref)[0]).toBe(said.atGate);
      expect(gateLines(ref).map((l) => l.text)).toContainEqual(expect.stringMatching(/^ {4}"Tell the account owner": may .+\. Stays off after publishing$/));
      approveB(ref);
      const play = await advance(t.f, ref, { runner: scripted });
      expect(play).toMatchObject({ status: "done", liveNotes: { lines: [said.live] } });
      expect(shownBy(ref)).toContain(said.live);
    }, 60_000);

    test("every step that writes waits for a switch: the first line says that nothing will be sent", async () => {
      t = tempFactory();
      /** Each live-run check also asks for `live_sends`, which stays off. */
      const { ref } = await toGateB(LIVE_EDIT, async (ctx) => {
        const wf = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")).workflowId as string;
        const settings = nodeNamed(ctx.play, wf, "Play settings");
        const edit = (id: string, change: object) => expect(buildEdit(ctx.play, ["workflows", "nodes", "update", wf, id, "--input", JSON.stringify(change)]).exitCode).toBe(0);
        edit(settings.id, { mergeInputMappingConfig: { ...settings.mergeInputMappingConfig, live_sends: { type: "static", value: "off" } } });
        for (const x of ["skipped:below_fit", "held:pending_ae_review"]) {
          const gate = nodeNamed(ctx.play, wf, `Live ledger? ${x}`);
          const config = JSON.parse(JSON.stringify(gate.rulesConditionalConfig));
          config.rules[0].condition.items.push({ type: "BinOp", dataPath: ["live_sends"], operator: "Equal", value: "on" });
          edit(gate.id, { rulesConditionalConfig: config, inputSchema: { ...gate.inputSchema, properties: { ...gate.inputSchema.properties, live_sends: { type: "string", sourceNodeId: settings.id, sourcePath: "$.live_sends" } } } });
        }
        buildEdit(ctx.play, ["workflows", "graph", "get", wf, "--mode", "full"]);
      });
      const waits = (x: string, when = " after publishing") => `"Write to Audiences: ${x}" stays off${when}: \`live_sends\` is "off" and the step needs "on". To turn it on later, in Clay set \`live_sends\` to "on" in "Play settings", then publish there.`;
      expect(notes(ref).slice(0, 3)).toEqual(["Nothing will be sent or written after publishing.", waits("skipped:below_fit"), waits("held:pending_ae_review")]);
      expect(byThePrompt(ref)).toMatchObject({ does: "Nothing will be sent or written after publishing" });
      approveB(ref);
      const play = await advance(t.f, ref, { runner: scripted });
      expect(play.liveNotes?.lines).toEqual(["This workflow is live, and it sends and writes nothing now.", waits("skipped:below_fit", ""), waits("held:pending_ae_review", "")]);
    }, 60_000);

    test.each([["made before Gate B showed what stays off", undefined], ["that shows another step as off", [{ id: "wfn_other", name: "Post it", why: "x" }]]])("an approval %s: Publish changes nothing and goes back to Gate B once, with the line", async (_, was) => {
      t = tempFactory();
      const { ref, snap } = await toGateB(LIVE_EDIT, behindSwitch("live_sends"));
      decideShown(t.f, ref, { gate: "B", decision: "approved", comment: "tell the AEs first", asIs: true, acceptUnverified: "The twin has no holdout data", ackNoStandards: true });
      shownOff(ref, was);
      const said = off("live_sends", "off", "on");
      const back = await next(ref);
      expect(back).toMatchObject({ stage: "gate_b", status: "gate" });
      expect(back.statusMessage).toStartWith(`Publish came back and published nothing, because your approval doesn't cover this: ${said.atGate} · what you said with it: "tell the AEs first", "The twin has no holdout data" · `);
      expect(isGateApproved(t.f, ref, "B")).toBe(false);
      expect(publishedId(ref, snap.workflowId)).toBeNull();
      expect(goLiveCalls()).toEqual([]);
      expect(notes(ref)[0]).toBe(said.atGate);
      // The same draft: nothing is built or tested again.
      expect(back.attempts.filter((a) => a.stage === "build" || a.stage === "verify")).toHaveLength(2);
      approveB(ref);
      expect(await advance(t.f, ref, { runner: scripted })).toMatchObject({ stage: "document", status: "done", liveNotes: { lines: [said.live] } });
    }, 60_000);

    test("an approval made before, of a play with nothing that stays off, is published as it is", async () => {
      t = tempFactory();
      const { ref } = await toGateB(LIVE_EDIT);
      approveB(ref);
      expect(signed(ref).staysOff).toEqual([]);
      shownOff(ref);
      const play = await advance(t.f, ref, { runner: scripted });
      expect(play).toMatchObject({ stage: "document", status: "done" });
      expect(play.liveNotes).toBeUndefined();
      expect(ops(ref)).not.toContain("Not all of it runs");
    }, 60_000);

    test("a step the person saw as staying off would run now: they are asked again", async () => {
      t = tempFactory();
      const { ref, snap } = await toGateB(LIVE_EDIT);
      approveB(ref);
      const write = nodeNamed(ref, snap.workflowId, "Write to Audiences: skipped:below_fit");
      shownOff(ref, [{ id: write.id, name: write.name, why: "x" }]);
      const back = await next(ref);
      expect(back).toMatchObject({ stage: "gate_b", status: "gate" });
      expect(back.statusMessage).toContain('"Write to Audiences: skipped:below_fit" was to stay off when you approved, and would now run after publishing.');
      expect(publishedId(ref, snap.workflowId)).toBeNull();
    }, 60_000);

    test("a Publish that stopped with golive.md's edits in the draft: the tested values are put back before Gate B asks again", async () => {
      t = tempFactory();
      const { ref, snap } = await toGateB(LIVE_EDIT, behindSwitch("live_sends"));
      approveB(ref);
      const mode = () => nodeNamed(ref, snap.workflowId, "Play settings").mergeInputMappingConfig.run_mode.candidates[0].value;
      let edited = false;
      ClayTwin.prototype.exec = function (args, cwd, scenario) {
        if (args.slice(0, 3).join(" ") === "workflows nodes update") edited = true;
        return edited && args.slice(0, 3).join(" ") === "workflows snapshots list" ? { exitCode: 1, stdout: "", stderr: '{"error":{"code":"bad","message":"no"}}' } : realExec.call(this, args, cwd, scenario);
      };
      expect((await next(ref)).stage).toBe("publish");
      ClayTwin.prototype.exec = realExec;
      expect(mode()).toBe("live");
      shownOff(ref);
      resetForRetry(t.f, ref);
      expect(await next(ref)).toMatchObject({ stage: "gate_b", status: "gate" });
      expect(mode()).toBe("test");
      expect(publishedId(ref, snap.workflowId)).toBeNull();
    }, 60_000);

    test("another step is off while a version may be live: that comes first, and the play stays at Publish", async () => {
      t = tempFactory();
      const { ref, snap } = await toGateB(LIVE_EDIT, behindSwitch("live_sends"));
      approveB(ref);
      shownOff(ref);
      injectFault(t.f.root, { command: "workflows publish", kind: "timeout", commit: false });
      clayx(["workflows", "publish", snap.workflowId, "--no-launch-sequences", "--name", "greenware lookalikes-01"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "publish", play: ref, mode: "twin" });
      const play = await next(ref);
      expect(play).toMatchObject({ stage: "publish", status: "blocked" });
      expect(play.statusMessage).toStartWith(`Publish: Gate B's approval doesn't cover this: ${off("live_sends", "off", "on").atGate} gw published nothing now. A publish sent at `);
      expect(isGateApproved(t.f, ref, "B")).toBe(true);
    }, 60_000);

    test("Clay keeps answering 500 about one function's columns: the draft says what runs, so it is published, with a note", async () => {
      t = tempFactory();
      const { ref, snap } = await toGateB(LIVE_EDIT);
      approveB(ref);
      injectFault(t.f.root, { command: "tables columns get", kind: "error", exitCode: 1, code: "server_error", message: "try later", times: 500 });
      const play = await advance(t.f, ref, { runner: scripted });
      expect(play).toMatchObject({ stage: "document", status: "done" });
      expect(publishedId(ref, snap.workflowId)).not.toBeNull();
      expect(play.liveNotes).toEqual({ lines: [], unsure: [expect.stringMatching(/^Clay gave no answer about .*t_suppress.* when this was published, also when asked again, so Greenware can't tell what "Suppression check" would do\.$/)] });
      // Everything runs: only the answer is missing.
      expect(ops(ref)).not.toContain("Not all of it runs");
      expect(ops(ref)).toContain("## What Greenware couldn't check\n\n- Clay gave no answer about ");
      expect(shownBy(ref)).toContain("so Greenware can't tell what \"Suppression check\" would do.");
      expect(nextStep(t.f, play).reason).toContain("read what couldn't be checked");
    }, 60_000);

    test("somebody published the draft in Clay: gw says what it did now, and what is live", async () => {
      const { ref, snap } = await approvedByOldGw(PRODUCTION);
      expect(new ClayTwin(t.f.root).exec(["workflows", "publish", snap.workflowId, "--no-launch-sequences"], t.f.root)!.exitCode).toBe(0);
      const play = await next(ref);
      expect(play.statusMessage).toContain(". gw published nothing now. ");
      expect(play.statusMessage).toContain(`. Clay shows ${snap.workflowId} live at snapshot ${snap.snapshotId}, the draft as it was tested, and this play has no record of that: somebody published it in Clay, or an earlier publish landed. Unpublish it there if it shouldn't run. Have it planned again: `);
      expect(play.statusMessage).not.toContain("no version live");
    }, 60_000);

    test("an earlier publish never got an answer: gw says that a version may still go live", async () => {
      const { ref, snap } = await approvedByOldGw(PRODUCTION);
      injectFault(t.f.root, { command: "workflows publish", kind: "timeout", commit: false });
      const sent = clayx(["workflows", "publish", snap.workflowId, "--no-launch-sequences", "--name", "greenware lookalikes-01"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "publish", play: ref, mode: "twin" });
      expect(sent.exitCode).toBe(81);
      const play = await next(ref);
      expect(play.statusMessage).toContain(". gw published nothing now. ");
      expect(play.statusMessage).toMatch(/A publish sent at .+, so it may still go live\. Look at .+ in Clay\./);
      expect(play.statusMessage!.match(/may still go live/g)).toHaveLength(1);
      expect(play.statusMessage).not.toContain("no version live");
    }, 60_000);

    test("a short outage while Publish reads the draft: the play waits and then publishes by itself", async () => {
      t = tempFactory();
      const { ref, snap } = await toGateB(LIVE_EDIT);
      approveB(ref);
      // Every try of that one read, and nothing else of Clay's.
      injectFault(t.f.root, { command: "workflows graph get", kind: "error", exitCode: 1, code: "server_error", message: "try later", times: 5 });
      const waiting = await next(ref);
      expect(waiting).toMatchObject({ stage: "publish", status: "ready", wait: { kind: "server", source: "clay" } });
      expect(publishedId(ref, snap.workflowId)).toBeNull();
      const play = await advance(t.f, ref, { runner: scripted, clock: { ...systemClock, now: () => Date.now() + 3_600_000 } });
      expect(play).toMatchObject({ stage: "document", status: "done" });
      expect(publishedId(ref, snap.workflowId)).not.toBeNull();
    }, 60_000);

    test("a short outage on a play Publish has to refuse: it waits too, and is refused once Clay answers", async () => {
      const { ref } = await approvedByOldGw();
      injectFault(t.f.root, { command: "workflows graph get", kind: "error", exitCode: 5, code: "network_error", message: "no route", times: 5 });
      expect(await next(ref)).toMatchObject({ stage: "publish", status: "ready", wait: { kind: "network", source: "clay" } });
      const play = await advance(t.f, ref, { runner: scripted, clock: { ...systemClock, now: () => Date.now() + 3_600_000 } });
      expect(play).toMatchObject({ stage: "publish", status: "blocked" });
      expect(play.statusMessage).toEndWith(REOPEN);
      expect(goLiveCalls()).toEqual([]);
    }, 60_000);

    test("a publish that already went live with the run mode at test is recorded, and gw show says so with what to do", async () => {
      const { ref, snap } = await approvedByOldGw(null);
      expect(new ClayTwin(t.f.root).exec(["workflows", "publish", snap.workflowId, "--no-launch-sequences"], t.f.root)!.exitCode).toBe(0);
      const play = await advance(t.f, ref, { runner: scripted });
      expect(play).toMatchObject({ stage: "document", status: "done" });
      expect(play.liveNotes).toEqual({ wrong: true, lines: [`This workflow is live, but not all of it runs. ${SHUT}. In Clay, set what holds it off to its live value and publish there. From then on it acts on real people, so try it on a few records first. Or start a new play: gw idea acme "change acme/lookalikes-01: ${RUN_MODE_REPLAN}"`] });
      const shown = shownBy(ref);
      expect(shown).toContain("This workflow is live, but not all of it runs.");
      expect(shown).toContain("Or start a new play: gw idea acme");
      expect(nextStep(t.f, play).reason).toContain("it is live, but a step that writes or sends stays off (gw show acme/lookalikes-01)");
      expect(readFileSync(join(playDir(t.f, ref), "ops.md"), "utf8")).toContain("## Not all of it runs\n\n- This workflow is live");
    }, 60_000);
  });

  test("golive.md says live and Build's check says production: Build is told, and the play never goes back to Plan", async () => {
    t = tempFactory();
    const { ref } = await toGateA(LIVE_EDIT);
    decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
    let tries = 0;
    const wrongGate = async (ctx: StageContext) => {
      if (tries++) return;
      const wf = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")).workflowId as string;
      const gate = (read(ref, ["workflows", "graph", "get", wf, "--mode", "full"]).nodes as Array<Record<string, any>>).find((n) => n.nodeType === "conditional" && JSON.stringify(n.rulesConditionalConfig ?? {}).includes('"live"'))!;
      const config = JSON.parse(JSON.stringify(gate.rulesConditionalConfig).replaceAll('"value":"live"', '"value":"production"'));
      expect(buildEdit(ref, ["workflows", "nodes", "update", wf, gate.id, "--input", JSON.stringify({ rulesConditionalConfig: config })]).exitCode).toBe(0);
      buildEdit(ref, ["workflows", "graph", "get", wf, "--mode", "full"]);
    };
    const play = await advance(t.f, ref, { runner: runner({ build: wrongGate }), maxSteps: 2 });
    const builds = play.attempts.filter((a) => a.stage === "build");
    expect(builds.map((a) => a.outcome)).toEqual(["flawed", "success"]);
    expect(builds[0]!.errors.join(" ")).toContain('Equal "live", the value golive.md sets');
    expect(play).toMatchObject({ stage: "verify", status: "ready" });
    expect(play.replanned).toBeUndefined();
  }, 60_000);
});

describe("the tested draft never holds go-live values (ORCHID-298)", () => {
  test("Gate B shows what will go live, while the draft still holds every tested value", async () => {
    t = tempFactory();
    const { ref, play, snap } = await toGateB();
    expect(limitOf(ref, snap.workflowId)).toBe(25);
    expect(triggerOf(ref, snap).batchProcessing).toBeUndefined();
    expect(play.statusMessage).toContain("Publish then applies 4 go-live edits from golive.md");
    const text = gateBLines(gateBReport(t.f, play)).map((l) => l.text).join("\n");
    expect(text).toContain(`Approving publishes snapshot ${snap.snapshotId} with golive.md's edits, which Publish applies`);
    expect(text).toContain("Will go live as (golive.md applied by Publish after you approve; the tested draft keeps the test values):");
    expect(text).toContain('Run mode: "live" (tested as "test"; node "Play settings" mergeInputMappingConfig.run_mode.candidates.0.value)');
    expect(text).toContain("Schedule: daily from 2026-12-05T09:00:00Z (America/New_York) · end date: 2027-01-31");
    expect(text).toContain("Batch: 50 per run");
    expect(text).toContain('Go-live edit [one-way]: node "Find similar companies" tools.0.inputMappingConfig.limit.value: 25 → 50 (');
    expect(text).toContain('"Suppression check": calls clay_function:function:t_suppress/, which can reach outside Clay');
    expect(gateBReport(t.f, play).goLive?.triggers).toEqual([
      { id: expect.stringMatching(/^trg_/), type: "audience_scheduled", audience: null, schedule: "daily from 2026-12-05T09:00:00Z (America/New_York)", batch: "50 per run", endDate: "2027-01-31" },
    ]);
  }, 60_000);

  test("the signed snapshot records each plan trigger's draft id", async () => {
    t = tempFactory();
    const { snap } = await toGateB();
    const id = Object.keys(snap.triggerSettings!)[0]!;
    expect(snap.planTriggers).toEqual({ [id]: "closed-won" });
  }, 60_000);

  test("editing build.json's triggers after Build does not retarget a named go-live edit (Pullfrog security finding)", async () => {
    t = tempFactory();
    const named = '# Go-live\n\n- trigger audience_scheduled "closed-won" batchProcessing: null → {"batchSize": 50}\n';
    const { ref, snap } = await toGateB(named);
    const id = Object.keys(snap.triggerSettings!)[0]!;
    const dir = playDir(t.f, ref);
    const buildFile = join(dir, "build.json");
    const built = readFileSync(buildFile, "utf8");
    const edited = JSON.stringify({ ...JSON.parse(built), triggers: [{ name: "closed-won", id: "trg_attacker" }] });
    writeFileSync(buildFile, edited);
    // Gate B resolves from the signed snapshot, so the tampered map changes nothing.
    const report = gateBReport(t.f, loadPlay(t.f, ref));
    expect(report.goLive?.triggers.map((x) => x.id)).toEqual([id]);
    expect(report.problems.join(" ")).not.toContain("no signed record");
    // It isn't what Audit read either, so nothing is approved on it. An edit after the approval changes nothing at Publish.
    expect(() => approveB(ref)).toThrow("build.json changed after Audit passed");
    writeFileSync(buildFile, built);
    approveB(ref);
    writeFileSync(buildFile, edited);
    const play = await advance(t.f, ref, { runner: scripted, maxSteps: 5 });
    expect(play.status).toBe("done");
    expect(goLiveCalls().some((c) => c.args.join(" ").startsWith(`workflows triggers update ${id}`))).toBe(true);
  }, 60_000);

  test("a run-mode edit is named as the run mode that goes live", async () => {
    t = tempFactory();
    const { ref } = await toGateB();
    writeFileSync(join(playDir(t.f, ref), "golive.md"), LIVE_EDIT);
    const text = gateBLines(gateBReport(t.f, loadPlay(t.f, ref))).map((l) => l.text).join("\n");
    expect(text).toContain('Run mode: "live" (tested as "test"; node "Play settings" mergeInputMappingConfig.run_mode.candidates.0.value)');
  }, 60_000);

  test("without golive.md Gate B says the tested draft goes live unchanged, with its trigger facts", async () => {
    t = tempFactory();
    const { ref, play } = await toGateB();
    rmSync(join(playDir(t.f, ref), "golive.md"));
    const text = gateBLines(gateBReport(t.f, play)).map((l) => l.text).join("\n");
    expect(text).toContain("Will go live as (no golive.md: the tested draft, unchanged):");
    expect(text).toContain("Batch: none: every run processes the whole segment");
    expect(text).toContain("Run mode: as tested");
    expect(text).not.toContain("Go-live edit");
  }, 60_000);

  test("a golive.md that never opens the live-run gate fails Build, naming the steps that would never run, and goes back to Plan and Gate A (ORCHID-739)", async () => {
    t = tempFactory();
    const { ref } = await toGateA(GOLIVE.replace(LIVE_EDIT, ""));
    decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
    const play = await advance(t.f, ref, { runner: scripted, maxSteps: 1 });
    // Build failed on it. No Build can pass this plan, so the play is at Plan again and the approval is gone with it.
    const events = readEvents(t.f, ref);
    expect(events.filter((e) => e.stage === "build" && e.type === "stage.ended").at(-1)?.data).toMatchObject({ outcome: "flawed" });
    expect(play).toMatchObject({ stage: "plan", status: "ready" });
    expect(isGateApproved(t.f, ref, "A")).toBe(false);
    const errors = play.replanned?.errors.join(" ") ?? "";
    expect(errors).toMatch(/would never run live: run_mode is "test" and "[^"]+" asks for "live", and golive\.md doesn't change that/);
    expect(errors).toContain("gw reopen acme/lookalikes-01 --gate A");
    // The same plan again gets no further: the play stops at Build, and never reaches Verify or Gate B.
    const same = runner({ plan: async (ctx) => writeFileSync(join(ctx.dir, "golive.md"), GOLIVE.replace(LIVE_EDIT, "")) });
    expect(await advance(t.f, ref, { runner: same })).toMatchObject({ stage: "gate_a", status: "gate" });
    approveShown(t.f, ref);
    const { stage, status } = await advance(t.f, ref, { runner: same });
    expect([stage, status]).toEqual(["build", "manual"]);
    expect(readEvents(t.f, ref).filter((e) => e.stage === "verify")).toEqual([]);
  }, 60_000);

  test("Build that applies a go-live value to the draft fails, naming the edit", async () => {
    t = tempFactory();
    const { ref } = await toGateA();
    decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
    const early = runner({
      build: async (ctx) => {
        const wf = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")).workflowId as string;
        const trg = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")).triggerIds[0] as string;
        buildEdit(ref, ["workflows", "triggers", "update", trg, "--input", JSON.stringify({ batchProcessing: { batchSize: 50 } })]);
        expect(wf).toStartWith("wf_");
      },
    });
    const play = await advance(t.f, ref, { runner: early, maxSteps: 3 });
    const errors = play.attempts.filter((a) => a.stage === "build").at(-1)?.errors.join(" ") ?? "";
    expect(errors).toContain('trigger audience_scheduled batchProcessing already holds the go-live value {"batchSize":50}');
    expect(errors).toContain("applied by Publish after Gate B");
    expect(play.stage).toBe("build");
  }, 60_000);

  test("Verify notes that state a go-live value are flagged at Gate B", async () => {
    t = tempFactory();
    const { ref } = await toGateB();
    const file = join(playDir(t.f, ref), "verification.md");
    writeFileSync(file, `${readFileSync(file, "utf8")}\nCarried forward: Find similar companies limit is now 50 for production.\n`);
    const report = gateBReport(t.f, loadPlay(t.f, ref));
    expect(report.mismatches.join(" ")).toMatch(/verification\.md line \d+ states go-live state .*holds node "Find similar companies" tools\.0\.inputMappingConfig\.limit\.value = 25/);
  }, 60_000);

  test("a free-form golive.md from an older plan can't be approved at Gate B", async () => {
    t = tempFactory();
    const { ref } = await toGateB();
    writeFileSync(join(playDir(t.f, ref), "golive.md"), "- Find similar companies: description → 'Go-live read-back fixture'\n");
    expect(() => approveB(ref)).toThrow(/golive\.md can't be applied as written.*gw reject acme\/lookalikes-01 --gate B --to plan/);
  }, 60_000);
});

describe("Publish applies golive.md after Gate B and reads it back (ORCHID-298)", () => {
  test("approve, publish: the edits are applied, published and read back; published.json and ops.md record them", async () => {
    t = tempFactory();
    const { ref, snap } = await toGateB();
    approveB(ref);
    const play = await advance(t.f, ref, { runner: scripted, maxSteps: 5 });
    expect(play.status).toBe("done");
    const dir = playDir(t.f, ref);
    const published = JSON.parse(readFileSync(join(dir, "published.json"), "utf8"));
    expect(published.publishedSnapshotId).not.toBe(snap.snapshotId); // the node edit took a new snapshot
    expect(publishedId(ref, snap.workflowId)).toBe(published.publishedSnapshotId);
    expect(published.goLive.testedSnapshotId).toBe(snap.snapshotId);
    // Signed too, so what Build recorded of the tested draft still answers for the version made of it.
    expect(loadPlay(t.f, ref).wentLive).toEqual({ workflowId: snap.workflowId, snapshotId: published.publishedSnapshotId, builtSnapshotId: snap.snapshotId });
    expect(published.publishedSnapshotId).not.toBe(snap.snapshotId);
    expect(published.goLive.edits.map((e: { readBack: unknown }) => e.readBack)).toEqual([50, { batchSize: 50 }, SCHEDULE, "live"]);
    expect(limitOf(ref, snap.workflowId)).toBe(50);
    expect(triggerOf(ref, snap)).toMatchObject({ batchProcessing: { batchSize: 50 }, scheduleConfig: SCHEDULE });
    expect(readFileSync(join(dir, "ops.md"), "utf8")).toContain("## Went live as");
    expect(goLiveCalls().map((e) => e.exitCode)).toEqual([0, 0, 0, 0]);
  }, 60_000);

  test("two edits under one key of one node both go live (ORCHID-603)", async () => {
    t = tempFactory();
    const two = [
      "# Go-live",
      "",
      '- node "Find similar companies" tools.0.inputMappingConfig.limit.value: 25 → 50',
      '- node "Find similar companies" tools.0.inputMappingConfig.domain.expression: "{{domain}}" → "{{company_domain}}"',
      "",
    ].join("\n");
    const { ref, snap } = await toGateB(two);
    approveB(ref);
    const play = await advance(t.f, ref, { runner: scripted, maxSteps: 5 });
    expect(play.status).toBe("done");
    expect(nodeNamed(ref, snap.workflowId, "Find similar companies").tools[0].inputMappingConfig).toMatchObject({ limit: { value: 50 }, domain: { expression: "{{company_domain}}" } });
  }, 60_000);

  test("a go-live edit that makes Clay re-create the node's incoming edge publishes; the edge keeps its endpoints (GitHub #163)", async () => {
    t = tempFactory();
    const { ref, snap } = await toGateB();
    const before = nodeNamed(ref, snap.workflowId, "Find similar companies").incomingEdges;
    approveB(ref);
    const play = await advance(t.f, ref, { runner: scripted, maxSteps: 5 });
    expect(play.status).toBe("done");
    const after = nodeNamed(ref, snap.workflowId, "Find similar companies").incomingEdges;
    expect(after.map((e: { sourceNode: string }) => e.sourceNode)).toEqual(before.map((e: { sourceNode: string }) => e.sourceNode));
    expect(after.map((e: { id: string }) => e.id)).not.toEqual(before.map((e: { id: string }) => e.id));
  }, 60_000);

  test("an edge added after Gate B stops a resumed go-live, named by its endpoints (GitHub #163, negative)", async () => {
    t = tempFactory();
    const { ref, snap } = await toGateB();
    approveB(ref);
    injectFault(t.f.root, { command: "workflows triggers update", kind: "error", exitCode: 5, code: "network_error", message: "connection reset" });
    let play = await advance(t.f, ref, { runner: scripted, maxSteps: 5 });
    expect(play).toMatchObject({ stage: "publish", status: "ready", wait: { kind: "network", source: "clay" } });
    const target = nodeNamed(ref, snap.workflowId, "Suppression check");
    const extra = nodeNamed(ref, snap.workflowId, "Find buyers by persona (max 3)");
    const wired = [...target.incomingEdges.map(({ sourceNode }: { sourceNode: string }) => ({ sourceNode })), { sourceNode: extra.id }];
    buildEdit(ref, ["workflows", "nodes", "update", snap.workflowId, target.id, "--input", JSON.stringify({ incomingEdges: wired })]);
    play = await advance(t.f, ref, { runner: scripted, maxSteps: 5 });
    expect(play).toMatchObject({ stage: "publish", status: "blocked" });
    expect(play.statusMessage).toContain("go-live changed more than golive.md names: edge Find buyers by persona (max 3) → Suppression check was added after Gate B");
    expect(play.statusMessage).not.toContain("(Suppression check) changed"); // wiring is reported once, as an edge
    expect(publishedId(ref, snap.workflowId)).toBeNull();
  }, 90_000);

  test("the go-live journal can't vouch for a change: the signed fingerprints decide (GitHub #163, negative)", async () => {
    t = tempFactory();
    const { ref, snap } = await toGateB();
    approveB(ref);
    injectFault(t.f.root, { command: "workflows triggers update", kind: "error", exitCode: 5, code: "network_error", message: "connection reset" });
    let play = await advance(t.f, ref, { runner: scripted, maxSteps: 5 });
    expect(play).toMatchObject({ stage: "publish", status: "ready", wait: { kind: "network", source: "clay" } });
    const other = nodeNamed(ref, snap.workflowId, "Suppression check");
    buildEdit(ref, ["workflows", "nodes", "update", snap.workflowId, other.id, "--input", JSON.stringify({ description: "edited after Gate B" })]);
    // The journal is a plain file: rewrite its tested copy so the change looks approved.
    const journalFile = join(t.f.root, ".greenware", "golive", "acme", "lookalikes-01.json");
    const journal = JSON.parse(readFileSync(journalFile, "utf8"));
    journal.draft[other.id].body.description = "edited after Gate B";
    writeFileSync(journalFile, JSON.stringify(journal));
    play = await advance(t.f, ref, { runner: scripted, maxSteps: 5 });
    expect(play).toMatchObject({ stage: "publish", status: "blocked" });
    expect(play.statusMessage).toContain(`node ${other.id} (Suppression check) changed after Gate B, and golive.md doesn't name it (compare the node in Clay with snapshot ${snap.snapshotId}`);
    expect(publishedId(ref, snap.workflowId)).toBeNull();
  }, 90_000);

  test("a target changed after Gate B stops Publish before anything is sent or published", async () => {
    t = tempFactory();
    const { ref, snap } = await toGateB();
    approveB(ref);
    const node = nodeNamed(ref, snap.workflowId, "Find similar companies");
    buildEdit(ref, ["workflows", "nodes", "update", snap.workflowId, node.id, "--input", JSON.stringify({ tools: [{ ...node.tools[0], inputMappingConfig: { ...node.tools[0].inputMappingConfig, limit: { type: "static", value: 99 } } }] })]);
    const play = await advance(t.f, ref, { runner: scripted, maxSteps: 5 });
    expect(play).toMatchObject({ stage: "publish", status: "blocked" });
    expect(play.statusMessage).toContain("the draft changed after Gate B");
    expect(goLiveCalls()).toEqual([]);
    expect(publishedId(ref, snap.workflowId)).toBeNull();
  }, 60_000);

  test("Clay answering an edit without storing it fails the read-back loudly; nothing is published", async () => {
    t = tempFactory();
    const { ref, snap } = await toGateB();
    approveB(ref);
    ClayTwin.prototype.exec = function (args, cwd, scenario) {
      if (args.slice(0, 3).join(" ") === "workflows nodes update") return { exitCode: 0, stdout: `${JSON.stringify({ nodeId: args[4], operation: "updated", workspace: { id: "ws_demo" } })}\n`, stderr: "" };
      return realExec.call(this, args, cwd, scenario);
    };
    const play = await advance(t.f, ref, { runner: scripted, maxSteps: 5 });
    expect(play).toMatchObject({ stage: "publish", status: "blocked" });
    expect(play.statusMessage).toContain('go-live read-back failed: node "Find similar companies" tools.0.inputMappingConfig.limit.value');
    expect(play.statusMessage).toContain("reads back 25, not 50");
    expect(play.statusMessage).toContain("gw published nothing now");
    expect(publishedId(ref, snap.workflowId)).toBeNull();
    expect(existsSync(join(playDir(t.f, ref), "published.json"))).toBe(false);
  }, 60_000);

  test("an interrupted go-live resumes under the same approval and publishes once; a change beyond the edits stops it", async () => {
    t = tempFactory();
    const { ref, snap } = await toGateB();
    approveB(ref);
    injectFault(t.f.root, { command: "workflows triggers update", kind: "error", exitCode: 5, code: "network_error", message: "connection reset" });
    let play = await advance(t.f, ref, { runner: scripted, maxSteps: 5 });
    expect(play).toMatchObject({ stage: "publish", status: "ready", wait: { kind: "network", source: "clay" } });
    expect(JSON.stringify(readEvents(t.f, ref))).toContain("Clay refused trigger audience_scheduled batchProcessing"); // gw logs has the error
    expect(limitOf(ref, snap.workflowId)).toBe(50); // the node edit went through before the trigger failed
    expect(existsSync(join(t.f.root, ".greenware", "golive", "acme", "lookalikes-01.json"))).toBe(true);

    // Someone edits another node meanwhile: the resumed go-live refuses to publish it.
    const other = nodeNamed(ref, snap.workflowId, "Suppression check");
    buildEdit(ref, ["workflows", "nodes", "update", snap.workflowId, other.id, "--input", JSON.stringify({ description: "edited after Gate B" })]);
    play = await advance(t.f, ref, { runner: scripted, maxSteps: 5 });
    expect(play.statusMessage).toMatch(/go-live changed more than golive\.md names: node \S+ \(Suppression check\) changed after Gate B, and golive\.md doesn't name it: description \(unset\) → "edited after Gate B"\./);
    expect(play.statusMessage).not.toContain("Find similar companies"); // the go-live edit re-created its edge: not a change
    expect(publishedId(ref, snap.workflowId)).toBeNull();

    // Put it back: the retry finishes the edits it hadn't applied and publishes once.
    const { description: _d, ...restored } = nodeNamed(ref, snap.workflowId, "Suppression check");
    expect(other.description).toBeUndefined();
    ClayTwin.prototype.exec = realExec;
    const twin = JSON.parse(readFileSync(join(t.f.root, ".greenware", "twin", "state.json"), "utf8"));
    const wf = twin.workflows[snap.workflowId];
    wf.nodes = wf.nodes.map((n: { id: string }) => (n.id === other.id ? restored : n));
    writeFileSync(join(t.f.root, ".greenware", "twin", "state.json"), JSON.stringify(twin));
    resetForRetry(t.f, ref);
    play = await advance(t.f, ref, { runner: scripted, maxSteps: 5 });
    expect(play.status).toBe("done");
    expect(goLiveCalls().map((e) => `${e.args[2]}:${e.exitCode}`)).toEqual(["update:0", "update:5", "update:0", "update:0", "update:0"]);
    expect(read(ref, ["workflows", "get", snap.workflowId]).publishedSnapshotId).toBe(JSON.parse(readFileSync(join(playDir(t.f, ref), "published.json"), "utf8")).publishedSnapshotId);
  }, 90_000);
});

describe("only Publish, after Gate B, can make a go-live edit (ORCHID-298, negative)", () => {
  const call = (ref: PlayRef, args: string[], stage: "publish" | "build" | "verify", engineGoLive?: true) =>
    clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage, play: ref, mode: "twin", ...(engineGoLive ? { engineGoLive } : {}) });
  const code = (r: { stderr: string }) => (JSON.parse(r.stderr.trim().split("\n").at(-1)!) as { error: { code: string } }).error.code;

  test("refused before Gate B, outside Publish, for another workflow or trigger, and for any other command or flag", async () => {
    t = tempFactory();
    const { ref, snap } = await toGateB();
    const node = nodeNamed(ref, snap.workflowId, "Find similar companies");
    const trg = Object.keys(snap.triggerSettings!)[0]!;
    const update = ["workflows", "nodes", "update", snap.workflowId, node.id, "--input", '{"description":"x"}'];
    // At Gate B, not approved, not running Publish.
    expect(code(call(ref, update, "publish", true))).toBe("go_live_edit_denied");
    approveB(ref);
    // Approved, but the play isn't running Publish yet.
    expect(code(call(ref, update, "publish", true))).toBe("go_live_edit_denied");
    savePlay(t.f, { ...loadPlay(t.f, ref), stage: "publish", status: "running" });
    // Without the engine's flag Publish may not edit the draft at all.
    expect(code(call(ref, update, "publish"))).toBe("stage_permission_denied");
    // Another stage can't borrow it.
    expect(code(call(ref, update, "verify", true))).toBe("go_live_edit_denied");
    // Only the two update shapes on the approved draft.
    expect(code(call(ref, ["workflows", "publish", snap.workflowId, "--no-launch-sequences"], "publish", true))).toBe("go_live_edit_denied");
    expect(code(call(ref, ["workflows", "nodes", "update", "wf_other", node.id, "--input", "{}"], "publish", true))).toBe("go_live_edit_denied");
    expect(code(call(ref, [...update, "--dry-run"], "publish", true))).toBe("go_live_edit_denied");
    expect(code(call(ref, ["workflows", "nodes", "delete", snap.workflowId, node.id], "publish", true))).toBe("go_live_edit_denied");
    expect(code(call(ref, ["workflows", "triggers", "update", "trg_other", "--input", "{}"], "publish", true))).toBe("go_live_edit_denied");
    expect(code(call(ref, ["workflows", "triggers", "update", trg, "--input", '{"status":"live"}', "--resume-paused-runs"], "publish", true))).toBe("go_live_edit_denied");
    // The one allowed shape goes through.
    expect(call(ref, update, "publish", true).exitCode).toBe(0);
  }, 60_000);
});

describe("a play an older Greenware left in its go-live pass (ORCHID-298)", () => {
  test("goes back to Build to restore the tested values, with the reason in feedback/", async () => {
    t = tempFactory();
    const { ref } = await toGateB();
    savePlay(t.f, { ...loadPlay(t.f, ref), stage: "verify", status: "ready", goLive: "applying" });
    const seen: string[] = [];
    await advance(t.f, ref, { runner: { name: "spy", runStage: async (ctx) => (seen.push(ctx.stage), scripted.runStage(ctx)) }, maxSteps: 1 });
    expect(seen).toEqual(["build"]);
    expect(loadPlay(t.f, ref).goLive).toBeUndefined();
    expect(readdirSync(join(playDir(t.f, ref), "feedback")).some((x) => x.startsWith("golive-restore-"))).toBe(true);
  }, 60_000);
});

describe("a play past Gate A with a free-form golive.md from before 0.15.0 (ORCHID-338)", () => {
  /** golive.md as 0.14 Plans wrote it: notes, with an arrow on line 3 that isn't an edit. */
  const OLD = ["# Go-live", "", "- Run mode: test → production", ""].join("\n");
  const FIX = 'gw reopen acme/lookalikes-01 --gate A --comment "rewrite golive.md as edits"';
  const spy = (seen: string[]): Runner => ({ name: "spy", runStage: async (ctx) => (seen.push(ctx.stage), scripted.runStage(ctx)) });

  /** A play whose Gate A an older Greenware approved with that golive.md, picked up again where `over` puts it. */
  async function pastGateAWithOldGoLive(over: Record<string, unknown>) {
    const { ref } = await toGateA();
    decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
    // 0.15.0 refuses to approve a free-form golive.md, so sign the approval over it the way an older Greenware did.
    writeFileSync(join(playDir(t.f, ref), "golive.md"), OLD);
    const { mac: _, ...approval } = JSON.parse(readFileSync(approvalPath(t.f, ref, "A"), "utf8"));
    writeFileSync(approvalPath(t.f, ref, "A"), JSON.stringify(signRecord(t.f.root, { ...approval, artifactHash: gateHash(t.f, ref, "A") })));
    savePlay(t.f, { ...loadPlay(t.f, ref), status: "ready", ...over });
    return ref;
  }

  test("left in the old go-live pass: blocked before Build runs, with the parse error and the one fix", async () => {
    t = tempFactory();
    const ref = await pastGateAWithOldGoLive({ stage: "verify", goLive: "applying" });
    const seen: string[] = [];
    const play = await advance(t.f, ref, { runner: spy(seen), maxSteps: 1 });
    expect(seen).toEqual([]);
    expect(play).toMatchObject({ stage: "verify", status: "blocked", goLive: "applying" });
    expect(play.statusMessage).toContain('golive.md line 3 has an arrow but is not an edit ("- Run mode: test → production")');
    expect(play.statusMessage).toContain("No stage ran.");
    expect(play.statusMessage).toEndWith(FIX);
    // gw show / gw next name the same fix, not a retry that would stop the same way.
    expect(nextStep(t.f, play)).toMatchObject({ action: "reopen", command: FIX, needsHuman: true });
  }, 60_000);

  test("not in the go-live pass: blocked before Build runs, and the named reopen sends it back to Plan", async () => {
    t = tempFactory();
    const ref = await pastGateAWithOldGoLive({ stage: "build" });
    const seen: string[] = [];
    const play = await advance(t.f, ref, { runner: spy(seen), maxSteps: 3 });
    expect(seen).toEqual([]);
    expect(play).toMatchObject({ stage: "build", status: "blocked" });
    expect(play.statusMessage).toEndWith(FIX);
    reopenGate(t.f, ref, { gate: "A", comment: "rewrite golive.md as edits" });
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "plan", status: "ready" });
  }, 60_000);

  test("the post-Build check names the same fix", async () => {
    t = tempFactory();
    const { ref } = await toGateB();
    savePlay(t.f, { ...loadPlay(t.f, ref), stage: "build", status: "ready" });
    // A golive.md that goes bad while Build runs (after the hold looked) is refused after Build with the same command.
    const play = await advance(t.f, ref, { runner: runner({ build: async (ctx) => writeFileSync(join(ctx.dir, "golive.md"), OLD) }), maxSteps: 1 });
    const errors = play.attempts.at(-1)!.errors;
    expect(play.attempts.at(-1)).toMatchObject({ stage: "build", outcome: "flawed" });
    expect(errors.some((e) => e.includes("golive.md line 3 has an arrow but is not an edit") && e.endsWith(FIX))).toBe(true);
  }, 60_000);
});

describe("Gate B labels each go-live edit one-way or two-way (ORCHID-337, ORCHID-752)", () => {
  /** The play at Gate B with its signed snapshot changed, as Build would have signed it. */
  const resign = (play: PlayRef, change: (nodes: NonNullable<NonNullable<ReturnType<typeof snapshotOf>>["draftNodes"]>) => void) => {
    const file = join(playDir(t.f, play), "snapshot.json");
    const { mac: _, ...snap } = JSON.parse(readFileSync(file, "utf8"));
    change(snap.draftNodes);
    writeFileSync(file, JSON.stringify(signRecord(t.f.root, snap)));
  };

  test("from the signed snapshot: every edit of a draft that calls a function is one-way, the trigger's and an enrichment's included", async () => {
    t = tempFactory();
    // The twin draft calls a function (Suppression check → t_suppress): Greenware can't see what it reaches.
    const golive = `${GOLIVE}- node "Suppression check" tools.0.inputMappingConfig.domain.expression: "{{domain}}" → "{{company_domain}}"\n`;
    const { play, snap } = await toGateB(golive);
    const findSimilar = Object.values(snap.draftNodes!).find((n) => n.name === "Find similar companies")!;
    expect(findSimilar).toMatchObject({ nodeType: "tool", tools: ["clay_action:pkg_clay/find-similar-companies"] });
    const report = gateBReport(t.f, play);
    expect(report.goLive!.doors.map((d) => d.door)).toEqual(["one-way", "one-way", "one-way", "one-way", "one-way"]);
    const lines = gateBLines(report).filter((l) => l.text.includes("Go-live edit")).map((l) => ({ ...l, text: l.text.slice(2) }));
    const fn = "calls clay_function:function:t_suppress/, which can reach outside Clay";
    expect(lines.map((l) => l.text)).toEqual([
      // "it feeds" when the snapshot records the wiring, "doesn't record what runs after it" when it doesn't.
      expect.stringMatching(/^  Go-live edit \[one-way\]: node "Find similar companies" tools\.0\.inputMappingConfig\.limit\.value: 25 → 50 \(.*"Suppression check": calls clay_function/),
      `  Go-live edit [one-way]: trigger audience_scheduled batchProcessing: null → {"batchSize":50} (changes when or on which records the workflow runs, and it feeds "Suppression check": ${fn})`,
      `  Go-live edit [one-way]: trigger audience_scheduled scheduleConfig: null → ${JSON.stringify(SCHEDULE)} (changes when or on which records the workflow runs, and it feeds "Suppression check": ${fn})`,
      expect.stringMatching(/^  Go-live edit \[one-way\]: node "Play settings" mergeInputMappingConfig\.run_mode\.candidates\.0\.value: "test" → "live" \(/),
      `  Go-live edit [one-way]: node "Suppression check" tools.0.inputMappingConfig.domain.expression: "{{domain}}" → "{{company_domain}}" (${fn})`,
    ]);
    // The board's approve confirm line says it too.
    const said = gateBLines(report).filter((l) => l.tone === "warn").map((l) => l.text.trim());
    expect(said.filter((l) => l.startsWith("Can't be undone: "))).toHaveLength(5);
    expect(said).toContainEqual(expect.stringMatching(/^Can't be undone: node "Play settings" mergeInputMappingConfig\.run_mode.*It feeds "Suppression check"/));
  }, 60_000);

  test("a play that only enriches: its edits are all two-way, and the approve line says nothing about one-way edits", async () => {
    t = tempFactory();
    const { play } = await toGateB();
    resign(play, (nodes) => {
      const [id] = Object.entries(nodes).find(([, n]) => n.name === "Suppression check")!;
      nodes[id]!.tools = ["clay_action:pkg_clay/enrich-company"];
    });
    expect(gateBReport(t.f, play).goLive!.doors.map((d) => d.door)).toEqual(["two-way", "two-way", "two-way", "two-way"]);
    const said = gateBLines(gateBReport(t.f, play)).map((l) => l.text.trim());
    expect(said.filter((l) => l.startsWith("Can be set back: "))).toHaveLength(4);
    expect(said.filter((l) => /^Can't be undone|one-way/.test(l))).toEqual([]);
  }, 60_000);

  const edit = (line: string) => parseGoLive(line).edits[0]!;
  const alone: string[] = [];
  const nodes = {
    nd_crm: { name: "Create SF task", hash: "h1", nodeType: "tool", tools: ["clay_action:d0c0a70d-7c1e-40de-b214-9d8d82672770/create-object"], from: alone },
    nd_code: { name: "Score fit", hash: "h2", nodeType: "code", tools: [], from: alone },
    nd_new: { name: "Hologram", hash: "h3", nodeType: "teleport", tools: [], from: alone },
    nd_old: { name: "Recorded before types", hash: "h4", from: alone },
    nd_msg: { name: "Tell the AE", hash: "h5", nodeType: "tool", tools: ["message"], from: alone },
    nd_fn: { name: "Call function", hash: "h6", nodeType: "tool", tools: ["clay_function:t_123/"], from: alone },
    nd_ai: { name: "Classify", hash: "h7", nodeType: "tool", tools: ["clay_action:67ba01e9-1898-4e7d-afe7-7ebe24819a57/use-ai?useCase=decision"], from: alone },
    nd_ai_old: { name: "Classify, settings not recorded", hash: "h7", nodeType: "tool", tools: ["clay_action:67ba01e9-1898-4e7d-afe7-7ebe24819a57/use-ai"], from: alone },
    nd_agent: { name: "Research agent", hash: "h8", nodeType: "agent", tools: [], from: alone },
    nd_add: { name: "Add contact", hash: "h9", nodeType: "tool", tools: ["clay_action:3f2a9c1e-uuid/add-contact"], from: alone },
    nd_hs: { name: "HubSpot lookup", hash: "h10", nodeType: "tool", tools: ["clay_action:3f2a9c1e-uuid/hubspot-company"], from: alone },
    nd_sw: { name: "Push to CRM", hash: "h11", nodeType: "tool", tools: ["clay_function:function:t_crm/"], from: ["nd_mode"] },
    nd_sub: { name: "Save deal", hash: "h12", nodeType: "subworkflow_call", tools: ["subworkflow:wf_save"], from: alone },
    nd_mode: { name: "Run mode", hash: "h15", nodeType: "code", tools: [], from: alone },
    nd_mode2: { name: "Run mode, enrichment only", hash: "h16", nodeType: "code", tools: [], from: alone },
    "(edges)": { name: "edges", hash: "h17" },
  };
  const switches: DoorSwitch[] = [
    { function: "t_crm", writesWhen: { "Dry Run": false }, label: "standard `crm.writes` (v2)", name: "CRM upsert" },
    { function: "wf_save", writesWhen: { Production: true }, label: "the write switch functions.md declares for wf_save" },
  ];
  test.each([
    ["the run mode on a node that reaches outside Clay", 'node "Tell the AE" inputs.run_mode: "test" → "production"', "one-way", "calls message, which can reach outside Clay"],
    ["the run mode upstream of a write", 'node "Run mode" code: "test" → "live"', "one-way", 'it feeds "Push to CRM": calls clay_function:function:t_crm/, which can reach outside Clay'],
    ["a step named after the run mode, with no step after it that writes: its name doesn't say what the edit sets", 'node "Run mode, enrichment only" code: "test" → "live"', "two-way", "a code node stays inside Clay"],
    ["the run mode on a node the snapshot doesn't have", 'node "Nowhere" run_mode: "test" → "live"', "one-way", "the snapshot has no record of this node"],
    ["a write switch turned on", 'node "Push to CRM" tools.0.inputMappingConfig.dry_run.value: true → false', "one-way", "turns on writes: CRM upsert (t_crm) writes to its system of record once `Dry Run` is false, per standard `crm.writes` (v2)"],
    ["a write switch kept in dry run", 'node "Push to CRM" tools.0.inputMappingConfig.dryRun.value: false → true', "two-way", "keeps CRM upsert (t_crm) in dry run (`Dry Run: true`), per standard `crm.writes` (v2)"],
    ["a workflow function's switch turned on", 'node "Save deal" inputMappingConfig.production.value: false → true', "one-way", "turns on writes: wf_save writes to its system of record once `Production` is true, per the write switch functions.md declares for wf_save"],
    ["a switch input on a node that doesn't call the switched function", 'node "Call function" tools.0.inputMappingConfig.dry_run.value: true → false', "one-way", "calls clay_function:t_123/, which can reach outside Clay"],
    ["a switch input set to text, not a boolean", 'node "Push to CRM" tools.0.inputMappingConfig.dry_run.value: true → "false"', "one-way", "calls clay_function:function:t_crm/, which can reach outside Clay"],
    ["a CRM-write node", 'node "Create SF task" tools.0.inputMappingConfig.dry_run.value: true → false', "one-way", "calls create-object, which can reach outside Clay"],
    ["a formula (code) node", 'node "Score fit" code: "a" → "b"', "two-way", "a code node stays inside Clay"],
    ["an unknown node type", 'node "Hologram" x: 1 → 2', "one-way", "a teleport node: Greenware can't tell what it reaches"],
    ["a node from a snapshot without types", 'node "Recorded before types" x: 1 → 2', "one-way", "the snapshot doesn't record the node's type"],
    ["a node the snapshot doesn't have", 'node "Nowhere" x: 1 → 2', "one-way", "the snapshot has no record of this node"],
    ["a message node", 'node "Tell the AE" message: "a" → "b"', "one-way", "calls message, which can reach outside Clay"],
    ["a table function call", 'node "Call function" x: 1 → 2', "one-way", "calls clay_function:t_123/, which can reach outside Clay"],
    ["a Use AI node Build read as Classify", 'node "Classify" x: 1 → 2', "two-way", "calls use-ai, inside Clay"],
    ["a Use AI node whose settings weren't recorded", 'node "Classify, settings not recorded" x: 1 → 2', "one-way", "calls use-ai, which can reach outside Clay"],
    ["an agent with no recorded tools", 'node "Research agent" x: 1 → 2', "one-way", "an agent with no recorded tool: Greenware can't tell what it reaches"],
    ["an action Clay's list doesn't have", 'node "Add contact" x: 1 → 2', "one-way", "calls add-contact, which can reach outside Clay"],
    ["a harmless-looking action Clay's list doesn't have", 'node "HubSpot lookup" x: 1 → 2', "one-way", "calls hubspot-company, which can reach outside Clay"],
  ])("%s", (_name, line, door, why) => {
    expect(editDoor(edit(line), nodes, switches)).toEqual({ door: door as "one-way" | "two-way", why });
  });

  /** find → route → send, and a score beside them; `last` is what the send step is. */
  const draft = (last: { nodeType: string; tools: string[] }, wired = true) => {
    const from = (...ids: string[]) => (wired ? { from: ids } : {});
    return {
      nd_find: { name: "Find email", nodeType: "tool", tools: ["clay_action:pkg_clay/find-people"], ...from("nd_trigger") },
      nd_route: { name: "Good fit?", nodeType: "conditional", tools: [], ...from("nd_find") },
      nd_send: { name: "Tell the AE", ...last, ...from("nd_route") },
      nd_score: { name: "Score fit", nodeType: "code", tools: [], ...from("nd_find") },
      "(edges)": { name: "edges" },
    };
  };
  const SEND = { nodeType: "tool", tools: ["message"] };
  const ENRICH = { nodeType: "tool", tools: ["clay_action:pkg_clay/enrich-company"] };
  const sends = '"Tell the AE": calls message, which can reach outside Clay';
  const doorOf = (line: string, nodes: Parameters<typeof editDoor>[1]) => editDoor(edit(line), nodes);

  test.each([
    ["the run mode", 'node "Good fit?" run_mode: "test" → "live"'],
    ["sends_enabled", 'node "Good fit?" inputs.sends_enabled: false → true'],
    ["a batch size", 'node "Find email" batchRunSettings.maxBatchSize: 5 → 50'],
    ["an enrichment's limit", 'node "Find email" tools.0.inputMappingConfig.limit.value: 3 → 25'],
  ])("%s upstream of a send step is one-way, and two-way when nothing after it sends", (_name, line) => {
    expect(doorOf(line, draft(SEND))).toEqual({ door: "one-way", why: `it feeds ${sends}` });
    expect(doorOf(line, draft(ENRICH)).door).toBe("two-way");
  });

  test.each([
    ["audience", 'trigger audience_scheduled segmentId: "seg_test" → "seg_live"'],
    ["schedule", 'trigger audience_scheduled scheduleConfig: null → {"a":1}'],
    ["batch size", 'trigger audience_scheduled batchProcessing: null → {"batchSize":50}'],
  ])("a trigger's %s is one-way when the draft has a send step, and two-way when it has none", (_name, line) => {
    expect(doorOf(line, draft(SEND))).toEqual({ door: "one-way", why: `changes when or on which records the workflow runs, and it feeds ${sends}` });
    expect(doorOf(line, draft(ENRICH))).toEqual({ door: "two-way", why: "changes when or on which records the workflow runs; set it back to undo" });
    // Nothing recorded about the steps it starts.
    const none: Array<Parameters<typeof editDoor>[1]> = [undefined, {}, { "(edges)": { name: "edges" } }];
    for (const nodes of none) expect(doorOf(line, nodes).door).toBe("one-way");
  });

  test("a step beside the send, not before it, stays two-way only when the snapshot records the wiring", () => {
    const line = 'node "Score fit" code: "a" → "b"';
    expect(doorOf(line, draft(SEND))).toEqual({ door: "two-way", why: "a code node stays inside Clay" });
    expect(doorOf(line, draft(SEND, false))).toEqual({ door: "one-way", why: `the snapshot doesn't record what runs after it, and the draft has ${sends}` });
    expect(doorOf(line, draft(ENRICH, false)).door).toBe("two-way");
  });

  test.each([
    ["its action", 'node "Find email" tools.0.actionKey: "find-people" → "send-message"'],
    ["a whole tool entry", 'node "Find email" tools.0: null → {"toolType":"clay_function"}'],
    ["all its tools", 'node "Find email" tools: null → []'],
    ["an AI step's use case", 'node "Find email" tools.0.inputMappingConfig.useCase.value: "decision" → "claygent"'],
    ["an MCP connection", 'node "Find email" tools.0.inputMappingConfig.mcpSettings.value: null → "crm"'],
    ["a waterfall's providers", 'node "Find email" waterfallConfig: null → {"providers":[{"actionKey":"push-data"}]}'],
    ["an AI step's whole settings, with another use case", 'node "Find email" tools.0.inputMappingConfig: null → {"useCase":{"type":"static","value":"claygent"}}'],
    ["an AI step's browser tools", 'node "Find email" tools.0.inputMappingConfig.browserTools.value: null → true'],
    ["a workflow function set inside a node's settings", 'node "Score fit" nodeConfig: null → {"subworkflowId":"wf_1"}'],
    ["a message on a step that had none", 'node "Score fit" message: null → {"body":"hi"}'],
  ])("an edit that changes what an inside step calls is one-way: %s", (_name, line) => {
    expect(doorOf(line, draft(ENRICH))).toEqual({ door: "one-way", why: "changes what the step calls, which the tested draft doesn't show" });
  });

  test("stepsBefore reads every place Clay keeps a connection, and says nothing when one can't be read", () => {
    const steps = [{ id: "a", outgoingEdges: [{ targetNode: "b" }] }, { id: "b", incomingEdges: [] }, { id: "c", incomingEdges: [{ sourceNodeId: "b" }] }];
    // An empty incomingEdges doesn't mean nothing is wired in: the summary or the other node may hold the edge.
    expect(stepsBefore(steps, [{ sourceNodeId: "a", targetNodeId: "c" }])).toEqual(new Map([["a", []], ["b", ["a"]], ["c", ["a", "b"]]]));
    expect(stepsBefore(steps, [{ sourceNodeId: "a" }])).toBeNull();
    expect(stepsBefore(steps, undefined)).toBeNull();
  });

  test("the snapshot records which workflow function a subworkflow_call node calls", () => {
    expect(nodeFacts({ nodeType: "subworkflow_call", subworkflowId: "wf_save" })).toEqual({ nodeType: "subworkflow_call", tools: ["subworkflow:wf_save"] });
    // Under nodeConfig, and prefixed, as other readers of the same graph body accept it (Pullfrog on #240).
    expect(nodeFacts({ nodeType: "subworkflow_call", nodeConfig: { subworkflowId: "workflow:wf_save" } })).toEqual({ nodeType: "subworkflow_call", tools: ["subworkflow:wf_save"] });
  });

  test("declared write switches: the client's standards first, then functions.md's on other functions, with catalog names", () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-switches-"));
    try {
      expect(declaredWriteSwitches(dir)).toEqual([]);
      const ctx = join(dir, ".greenware", "context", "client");
      mkdirSync(ctx, { recursive: true });
      writeFileSync(join(ctx, "standards.json"), JSON.stringify({ standards: [{ key: "crm.writes", rule: "Dry run first", writeSwitch: [{ function: "t_crm", writesWhen: { "Dry Run": false } }], version: 2, by: "brandon", at: "2026-12-01T00:00:00Z" }] }));
      writeFileSync(join(ctx, "functions.md"), "# Functions\n\n### CRM upsert\n- Id: `function:t_crm`\n- Write switch: `Production`=true\n\n### Save deal\n- Id: `workflow:wf_save`\n- Write switch: `Production`=true\n");
      writeFileSync(join(ctx, "functions.json"), JSON.stringify({ functions: [{ id: "function:t_crm", name: "CRM upsert" }, { id: "workflow:wf_save", name: "Save deal" }] }));
      expect(declaredWriteSwitches(dir)).toEqual([
        { function: "t_crm", writesWhen: { "Dry Run": false }, label: "standard `crm.writes` (v2)", name: "CRM upsert" },
        { function: "wf_save", writesWhen: { Production: true }, label: "the write switch functions.md declares for wf_save", name: "Save deal" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("a boolean go-live edit is claimed only by a line that assigns it, not one that merely says true (ORCHID-604)", () => {
  const dir = mkdtempSync(join(tmpdir(), "gw-claims-"));
  try {
    const edits = [{ target: { kind: "node", name: "Write to CRM" }, path: ["inputs", "dryRun", "value"], from: true, to: false }] as unknown as Parameters<typeof goLiveClaims>[1];
    const claims = (line: string) => {
      writeFileSync(join(dir, "verification.md"), `${line}\n`);
      return goLiveClaims(dir, edits);
    };
    expect(claims("Write to CRM: dry run confirmed true, the returned value is false for suppressed rows")).toEqual([]);
    expect(claims("The Write to CRM dryRun check returned value false as expected")).toEqual([]);
    expect(claims("Write to CRM dryRun: false")).toHaveLength(1);
    expect(claims("dryRun is set to `false` on Write to CRM")).toHaveLength(1);
    expect(claims("Write to CRM dryRun: true")).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("go-live edits publish when a trigger holds private values: they are compared by hash, and written back nowhere (ORCHID-765)", async () => {
  t = tempFactory();
  const inputs = { owner: "jane.doe@northwind.example", headers: { "X-Acme-Env": "sandbox", "X-Api-Key": "q7Zp2Lx9Vb4Nc8Rt" } };
  const { ref } = await toGateA(GOLIVE);
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
  const play = await advance(t.f, ref, {
    runner: runner({
      build: async (ctx) => {
        const wf = (JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")) as { workflowId: string }).workflowId;
        const id = (read(ref, ["workflows", "graph", "get", wf, "--mode", "full"]).summary.triggers as Array<{ id: string }>)[0]!.id;
        expect(buildEdit(ref, ["workflows", "triggers", "update", id, "--input", JSON.stringify({ inputs })]).exitCode).toBe(0);
      },
    }),
    maxSteps: 20,
  });
  expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
  const snap = snapshotOf(t.f, ref)!;
  expect(JSON.stringify(snap)).not.toContain("sandbox");
  approveB(ref);
  const done = await advance(t.f, ref, { runner: scripted });
  expect([done.stage, done.status, done.statusMessage]).toEqual(["document", "done", done.statusMessage]);
  // Clay still has the real values, beside the go-live edit of the same trigger.
  expect(triggerOf(ref, snap)).toMatchObject({ inputs, batchProcessing: { batchSize: 50 } });
}, 60_000);

test("a refused publish puts back a trigger's private value as Clay had it, never the mark the snapshot shows (ORCHID-765, ORCHID-770)", async () => {
  t = tempFactory();
  const tested = { owner: "jane.doe@northwind.example", headers: { "X-Api-Key": "q7Zp2Lx9Vb4Nc8Rt" } };
  const { ref } = await toGateA(`${GOLIVE}- trigger audience_scheduled inputs.owner: "jane.doe@northwind.example" → "sam.roe@northwind.example"\n`);
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
  const triggerId = (wf: string) => (read(ref, ["workflows", "graph", "get", wf, "--mode", "full"]).summary.triggers as Array<{ id: string }>)[0]!.id;
  const withInputs = (inputs: object) => runner({
    build: async (ctx) => {
      const { workflowId } = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")) as { workflowId: string };
      expect(buildEdit(ref, ["workflows", "triggers", "update", triggerId(workflowId), "--input", JSON.stringify({ inputs })]).exitCode).toBe(0);
    },
  });
  expect(await advance(t.f, ref, { runner: withInputs(tested), maxSteps: 20 })).toMatchObject({ stage: "gate_b", status: "gate" });
  const snap = snapshotOf(t.f, ref)!;
  expect(JSON.stringify(snap.triggerSettings)).not.toContain("jane.doe");
  approveB(ref);
  injectFault(t.f.root, { command: "workflows publish", kind: "error", exitCode: 2, code: "validation_error", message: 'Cannot publish: Node "Find similar companies": input "limit" no longer accepts a static value' });
  const back = await advance(t.f, ref, { runner: scripted, maxSteps: 1 });
  expect([back.stage, back.status, back.statusMessage]).toEqual(["build", "ready", back.statusMessage]);
  expect(publishedId(ref, snap.workflowId)).toBeNull();
  const now = triggerOf(ref, snap);
  expect(now.inputs).toEqual(tested);
  expect(now.batchProcessing ?? null).toBeNull();

  // A new key reads the same in the snapshot, so only its hash tells the person that Build changed the trigger.
  const again = await advance(t.f, ref, { runner: withInputs({ ...tested, headers: { "X-Api-Key": "w3Rk8Tn5Hd1Mf6Ys" } }), maxSteps: 20 });
  expect([again.stage, again.status]).toEqual(["gate_b", "gate"]);
  expect(snapshotOf(t.f, ref)!.triggerSettings![triggerId(snap.workflowId)]!.inputs).toEqual(snap.triggerSettings![triggerId(snap.workflowId)]!.inputs);
  expect(again.statusMessage).toContain("changed the trigger settings");
}, 60_000);

test("golive.md gone after a failed publish: the values to set back are the trigger's own, never the marks the snapshot shows (ORCHID-765, ORCHID-770)", async () => {
  t = tempFactory();
  const { ref } = await toGateA(`${GOLIVE}- trigger audience_scheduled inputs.owner: "jane.doe@northwind.example" → "sam.roe@northwind.example"\n`);
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
  const play = await advance(t.f, ref, {
    runner: runner({
      build: async (ctx) => {
        const { workflowId } = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")) as { workflowId: string };
        const id = (read(ref, ["workflows", "graph", "get", workflowId, "--mode", "full"]).summary.triggers as Array<{ id: string }>)[0]!.id;
        expect(buildEdit(ref, ["workflows", "triggers", "update", id, "--input", JSON.stringify({ inputs: { owner: "jane.doe@northwind.example", phone: "+1 415 555 0132" } })]).exitCode).toBe(0);
      },
    }),
    maxSteps: 20,
  });
  expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
  approveB(ref);
  injectFault(t.f.root, { command: "workflows publish", kind: "error", exitCode: 1, code: "quota_exceeded", message: "The plan has no published workflow left" });
  expect(await advance(t.f, ref, { runner: scripted, maxSteps: 1 })).toMatchObject({ stage: "publish", status: "blocked" });
  rmSync(join(playDir(t.f, ref), "golive.md"));
  let said = "";
  try {
    reopenGate(t.f, ref, { gate: "B", comment: "Lower the limit of Find similar companies to 10" });
  } catch (e) {
    said = (e as Error).message;
  }
  expect(said).toContain('inputs.owner is "sam.roe@northwind.example", set it back to "jane.doe@northwind.example"');
  expect(said).not.toContain("hidden-by-greenware");
  expect(said).not.toContain("inputs.phone"); // the same as it was tested
}, 60_000);
