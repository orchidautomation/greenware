import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SPECS } from "../src/cli/args.ts";
import { clearFaults, injectFault } from "../src/clay/twin-faults.ts";
import { acceptFindings, advance, resetForRetry } from "../src/core/engine.ts";
import { sha256 } from "../src/core/fsutil.ts";
import { loadApproval } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir, refString, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, type TempFactory, tempFactory } from "./helpers.ts";

// S3 (GREE-14 #8 #10 #11 #12 #17 #18 #20, GREE-17 #8): loop budget and retry semantics.
// Each test is a probe from handoffs/GREE-14-probes/ turned into a regression test.

let t: TempFactory;
afterEach(() => t?.cleanup());

const scripted = new ScriptedRunner("lookalikes");
type Override = (ctx: StageContext) => Promise<{ ok: boolean; error?: string }>;

async function toGateA() {
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-01" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Exercise the twin with the available holdout data" });
  return ref;
}

function withOverrides(over: Partial<Record<string, Override>>, seen: string[] = []): Runner {
  return {
    name: "scripted+",
    runStage: (ctx) => {
      seen.push(ctx.stage);
      return over[ctx.stage] ? over[ctx.stage]!(ctx) : scripted.runStage(ctx);
    },
  };
}

/** A Verify run whose verdicts are edited by `edit` after the scripted run wrote them. */
function verifyWith(edit: (verdicts: Record<string, unknown>[]) => void): Override {
  return async (ctx) => {
    const r = await scripted.runStage(ctx);
    const p = join(ctx.dir, "verification.json");
    const v = JSON.parse(readFileSync(p, "utf8"));
    edit(v.verdicts);
    writeFileSync(p, JSON.stringify(v));
    return r;
  };
}

const failsFixable = (tag = "x") => verifyWith((v) => (v[2] = { id: "A3", status: "failed", evidence: "customer acme.com surfaced", fix: `suppress customers (${tag})` }));
const needsHumanA4 = verifyWith((v) => (v[3] = { id: "A4", status: "failed", needsHuman: true, evidence: "no Salesforce connection", fix: "connect Salesforce" }));
const feedbackFiles = (ref: PlayRef, prefix: string) => {
  const dir = join(playDir(t.f, ref), "feedback");
  return existsSync(dir) ? readdirSync(dir).filter((x) => x.startsWith(prefix)).sort() : [];
};
const count = (stages: string[], stage: string) => stages.filter((s) => s === stage).length;

describe("the loop budget (GREE-14 #10)", () => {
  test("maxBuildLoops N gives N fix rounds: the failure after N rounds stops, and the budget isn't inflated", async () => {
    t = tempFactory();
    const ref = await toGateA();
    const seen: string[] = [];
    const play = await advance(t.f, ref, { runner: withOverrides({ verify: failsFixable() }, seen), maxSteps: 40 });
    expect(play).toMatchObject({ stage: "verify", status: "manual", buildLoops: 3 });
    expect(count(seen, "build")).toBe(4); // the first build and three fix rounds
    expect(count(seen, "verify")).toBe(4);
    expect(play.statusMessage).toContain("3 build loops without passing verify");
  }, 60_000);

  test("with maxBuildLoops 1, --fix works once (0 used) and the next failure stops", async () => {
    t = tempFactory();
    t.f.config.maxBuildLoops = 1;
    const ref = await toGateA();
    let play = await advance(t.f, ref, { runner: withOverrides({ verify: needsHumanA4 }), maxSteps: 30 });
    expect(play).toMatchObject({ stage: "verify", status: "manual", buildLoops: 0 });
    play = acceptFindings(t.f, ref, { comment: "Connect it, then test again", fix: "all", by: "sam" });
    expect(play).toMatchObject({ stage: "build", status: "ready", buildLoops: 1 });
    play = await advance(t.f, ref, { runner: withOverrides({ verify: needsHumanA4 }), maxSteps: 30 });
    expect(play).toMatchObject({ stage: "verify", status: "manual", buildLoops: 1 });
    expect(() => acceptFindings(t.f, ref, { comment: "again", fix: "all" })).toThrow(/has no build loop left \(1 used, maxBuildLoops 1\)/);
  }, 60_000);

  test("a Gate B rejection takes a loop while one is left, and stops the play only when none is", async () => {
    t = tempFactory();
    t.f.config.maxBuildLoops = 2;
    const ref = await toGateA();
    await advance(t.f, ref, { runner: scripted });
    decideGate(t.f, ref, { gate: "B", decision: "rejected", comment: "Round one", to: "build" });
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "build", status: "ready", buildLoops: 1 });
    await advance(t.f, ref, { runner: scripted });
    decideGate(t.f, ref, { gate: "B", decision: "rejected", comment: "Round two", to: "build" });
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "build", status: "ready", buildLoops: 2 });
    await advance(t.f, ref, { runner: scripted });
    decideGate(t.f, ref, { gate: "B", decision: "rejected", comment: "Round three", to: "build" });
    const stopped = loadPlay(t.f, ref);
    expect(stopped).toMatchObject({ stage: "build", status: "manual", buildLoops: 2 });
    expect(stopped.statusMessage).toContain("--from build");
  }, 60_000);
});

describe("a plain accept at a budget stop (GREE-14 #8, GREE-17 #8)", () => {
  test("is refused with nothing recorded, points to retry --from build, and the retry leaves no phantom acceptances at Gate B", async () => {
    t = tempFactory();
    const ref = await toGateA();
    const name = refString(ref);
    let failing = true;
    const verify: Override = (ctx) => (failing ? failsFixable()(ctx) : scripted.runStage(ctx));
    let play = await advance(t.f, ref, { runner: withOverrides({ verify }), maxSteps: 40 });
    expect(play).toMatchObject({ stage: "verify", status: "manual", buildLoops: 3 });

    const step = nextStep(t.f, play);
    expect(step.command).toBe(`gw retry ${name} --from build`);
    expect((step.alternatives ?? []).map((a) => a.command)).not.toContain(`gw accept ${name} --comment "<their words>"`);

    const accepted = feedbackFiles(ref, "accepted-").length;
    expect(() => acceptFindings(t.f, ref, { comment: "ship it", by: "sam" })).toThrow(new RegExp(`no build loop left \\(3 used, maxBuildLoops 3\\).*A3.*gw retry ${name} --from build`, "s"));
    expect(() => acceptFindings(t.f, ref, { comment: "fix it", fix: "all", by: "sam" })).toThrow(/nothing to send back to Build/); // A3 isn't a needs-a-human finding
    play = loadPlay(t.f, ref);
    expect(play).toMatchObject({ stage: "verify", status: "manual", buildLoops: 3 });
    expect(play.accepted).toBeUndefined();
    expect(feedbackFiles(ref, "accepted-")).toHaveLength(accepted);

    failing = false;
    expect(resetForRetry(t.f, ref, "build").buildLoops).toBe(0);
    play = await advance(t.f, ref, { runner: withOverrides({ verify }), maxSteps: 40 });
    expect(play.stage).toBe("gate_b");
    expect(play.statusMessage).not.toContain("accepted by a person");
    expect(play.accepted).toBeUndefined();
  }, 90_000);

  test("still works when nothing fixable is left, even with the budget spent", async () => {
    t = tempFactory();
    const ref = await toGateA();
    await advance(t.f, ref, { runner: withOverrides({ verify: needsHumanA4 }), maxSteps: 30 });
    savePlay(t.f, { ...loadPlay(t.f, ref), buildLoops: t.f.config.maxBuildLoops });
    const play = acceptFindings(t.f, ref, { comment: "We connect Salesforce after launch", by: "sam" });
    expect(play).toMatchObject({ stage: "audit", status: "ready" });
    expect(play.accepted?.map((x) => x.finding)).toEqual(["A4"]);
  }, 60_000);
});

describe("retry and the loop budget (GREE-14 #11)", () => {
  test("a plain retry after a crash keeps the budget; --from and --fresh-budget reset it", async () => {
    t = tempFactory();
    const ref = await toGateA();
    let verifies = 0;
    const crashy: Override = async (ctx) => {
      verifies++;
      if (verifies === 3) return { ok: false, error: "claude exited 1: API overloaded" };
      return failsFixable()(ctx);
    };
    const seen: string[] = [];
    let play = await advance(t.f, ref, { runner: withOverrides({ verify: crashy }, seen), maxSteps: 40 });
    expect(play).toMatchObject({ stage: "verify", status: "blocked", buildLoops: 2 });

    play = resetForRetry(t.f, ref);
    expect(play).toMatchObject({ stage: "verify", status: "ready", buildLoops: 2 });
    play = await advance(t.f, ref, { runner: withOverrides({ verify: crashy }, seen), maxSteps: 40 });
    expect(play).toMatchObject({ status: "manual", buildLoops: 3 });
    expect(count(seen, "build")).toBe(4); // the first build and three fix rounds in all, though the crash came in between

    expect(resetForRetry(t.f, ref, undefined, { freshBudget: true })).toMatchObject({ stage: "verify", status: "ready", buildLoops: 0 });
    savePlay(t.f, { ...loadPlay(t.f, ref), status: "manual", buildLoops: 3 });
    expect(resetForRetry(t.f, ref, "verify")).toMatchObject({ stage: "verify", status: "ready", buildLoops: 0 });
  }, 90_000);

  test("gw retry takes --fresh-budget", () => {
    expect(SPECS.retry!.boolean).toContain("fresh-budget");
  });
});

describe("a plain retry at a needs-a-human stop (GREE-14 #12)", () => {
  test("is refused while nobody ruled, names accept and accept --fix, and an explicit --from still re-runs", async () => {
    t = tempFactory();
    const ref = await toGateA();
    const name = refString(ref);
    let play = await advance(t.f, ref, { runner: withOverrides({ verify: needsHumanA4 }), maxSteps: 30 });
    expect(play).toMatchObject({ stage: "verify", status: "manual" });
    const message = play.statusMessage;

    expect(() => resetForRetry(t.f, ref)).toThrow(new RegExp(`A4.*gw accept ${name}.*--fix all`, "s"));
    expect(() => resetForRetry(t.f, ref, undefined, { freshBudget: true })).toThrow(/gw accept/);
    expect(loadPlay(t.f, ref)).toMatchObject({ status: "manual", statusMessage: message });

    const step = nextStep(t.f, play);
    expect((step.alternatives ?? []).map((a) => a.command)).not.toContain(`gw retry ${name}`);

    play = resetForRetry(t.f, ref, "verify");
    expect(play).toMatchObject({ stage: "verify", status: "ready" });
  }, 60_000);

  test("a stop whose report failed validation still takes a plain retry", async () => {
    t = tempFactory();
    const ref = await toGateA();
    const broken: Override = async (ctx) => {
      const r = await scripted.runStage(ctx);
      const p = join(ctx.dir, "verification.json");
      const v = JSON.parse(readFileSync(p, "utf8"));
      v.verdicts = v.verdicts.slice(1);
      writeFileSync(p, JSON.stringify(v));
      return r;
    };
    const play = await advance(t.f, ref, { runner: withOverrides({ verify: broken }), maxSteps: 30 });
    expect(play).toMatchObject({ stage: "verify", status: "manual" });
    expect(resetForRetry(t.f, ref).status).toBe("ready");
  }, 60_000);
});

describe("Verify keeps earlier acceptances, keyed by snapshot (GREE-14 #17)", () => {
  test("a finding a person accepted on one draft is carried to the next draft when it is raised again unchanged", async () => {
    t = tempFactory();
    const ref = await toGateA();
    let n = 0;
    const verify: Override = verifyWith((v) => {
      n++;
      v[1] = { id: "A2", status: "failed", needsHuman: true, evidence: "over the test ceiling", fix: "Accept or reject the 180-credit test overrun" };
      if (n === 1) v[0] = { id: "A1", status: "failed", evidence: "dropped", fix: "Hold lookup-failed rows" };
    });
    let play = await advance(t.f, ref, { runner: withOverrides({ verify }), maxSteps: 30 });
    expect(play).toMatchObject({ stage: "verify", status: "manual" });
    const first = snapshotOf(t.f, play)!.snapshotId;

    // A plain accept rules on A2; the Build-fixable A1 goes back to Build either way.
    play = acceptFindings(t.f, ref, { comment: "Hold them. The overrun is fine, allowance 200.", by: "sam" });
    expect(play.stage).toBe("build");
    expect(play.accepted?.map((x) => [x.finding, x.snapshotId])).toEqual([["A2", first]]);

    play = await advance(t.f, ref, { runner: withOverrides({ verify }), maxSteps: 30 });
    expect(play.stage).toBe("gate_b"); // A2 comes back unchanged and isn't asked again
    const second = snapshotOf(t.f, play)!.snapshotId;
    expect(second).not.toBe(first);
    expect(play.accepted?.map((x) => [x.finding, x.snapshotId])).toEqual([["A2", second]]);
    expect(play.accepted![0]!.text).toContain("allowance 200");
  }, 90_000);

  test("a finding accepted under another plan is asked again, word for word the same or not (ORCHID-775)", async () => {
    t = tempFactory();
    const ref = await toGateA();
    const verify: Override = verifyWith((v) => (v[1] = { id: "A2", status: "failed", needsHuman: true, evidence: "over the ceiling", fix: "Accept or reject the 180-credit overrun" }));
    const run = () => advance(t.f, ref, { runner: withOverrides({ verify }), maxSteps: 30 });
    await run();
    expect(acceptFindings(t.f, ref, { comment: "The overrun is fine.", by: "sam" }).accepted).toMatchObject([{ finding: "A2", plan: loadApproval(t.f, ref, "A")!.artifactHash }]);
    // The same draft and the same words, once with the ruling given on this plan and once on another.
    const again = (plan?: string) => {
      const play = loadPlay(t.f, ref);
      savePlay(t.f, { ...play, stage: "verify", status: "ready", accepted: play.accepted!.map((x) => (plan ? { ...x, plan } : x)) });
      return run();
    };
    expect((await again()).stage).toBe("gate_b");
    const play = await again("a hash of another plan");
    expect(play).toMatchObject({ stage: "verify", status: "manual" });
    expect(play.statusMessage).toContain("A2: Accept or reject the 180-credit overrun");
  }, 90_000);

  test("a finding whose text changed is asked again", async () => {
    t = tempFactory();
    const ref = await toGateA();
    let n = 0;
    const verify: Override = verifyWith((v) => {
      n++;
      v[1] = { id: "A2", status: "failed", needsHuman: true, evidence: "over the ceiling", fix: n === 1 ? "Accept or reject the 180-credit overrun" : "Accept or reject the 400-credit overrun" };
      if (n === 1) v[0] = { id: "A1", status: "failed", evidence: "dropped", fix: "Hold lookup-failed rows" };
    });
    await advance(t.f, ref, { runner: withOverrides({ verify }), maxSteps: 30 });
    acceptFindings(t.f, ref, { comment: "Hold them; the overrun is fine.", by: "sam" });
    const play = await advance(t.f, ref, { runner: withOverrides({ verify }), maxSteps: 30 });
    expect(play).toMatchObject({ stage: "verify", status: "manual" });
    expect(play.statusMessage).toContain("A2: Accept or reject the 400-credit overrun");
  }, 90_000);

  test("a ruling on a finding with an address taken out is asked again on the next draft, cited or not: another address reads the same", async () => {
    for (const cites of [{}, { ruling: "verify.A2" }]) {
      t = tempFactory();
      const ref = await toGateA();
      let n = 0;
      const verify: Override = verifyWith((v) => {
        n++;
        v[1] = { id: "A2", status: "failed", needsHuman: true, evidence: "sent", fix: `Accept that ${n === 1 ? "sam" : "kim"}@globex.example is written to`, ...(n > 1 ? cites : {}) };
        if (n === 1) v[0] = { id: "A1", status: "failed", evidence: "dropped", fix: "Hold lookup-failed rows" };
      });
      const run = () => advance(t.f, ref, { runner: withOverrides({ verify }), maxSteps: 30 });
      await run();
      acceptFindings(t.f, ref, { comment: "Hold them. That one asked for it.", by: "sam" });
      const asked = await run();
      expect(asked).toMatchObject({ stage: "verify", status: "manual" });
      expect(asked.statusMessage).toContain("A2: Accept that … is written to");
      // Ruled on for this draft, the play goes on.
      acceptFindings(t.f, ref, { comment: "This one asked for it too.", by: "sam" });
      expect(await run()).toMatchObject({ stage: "gate_b", status: "gate" });
      t.cleanup();
    }
  }, 90_000);

  test("the Verify prompt points at the rulings", () => {
    expect(readFileSync(join(import.meta.dir, "..", "prompts", "stages", "verify.md"), "utf8")).toContain("feedback/accepted-verify-");
  });
});

describe("fix lists are timestamped (GREE-14 #18)", () => {
  test("a retry's fix lists never overwrite the first budget's, and the newest sorts last", async () => {
    t = tempFactory();
    const ref = await toGateA();
    let tag = "FIRST-BUDGET";
    const runner = () => withOverrides({ verify: (ctx) => failsFixable(tag)(ctx) });
    await advance(t.f, ref, { runner: runner(), maxSteps: 40 });
    const first = feedbackFiles(ref, "verify-");
    expect(first).toHaveLength(4);
    expect(first.every((name) => /^verify-\d{13}\.md$/.test(name))).toBe(true);

    tag = "SECOND-BUDGET";
    resetForRetry(t.f, ref, "build");
    await advance(t.f, ref, { runner: runner(), maxSteps: 40 });
    const all = feedbackFiles(ref, "verify-");
    expect(all).toHaveLength(8);
    expect(all.slice(0, 4)).toEqual(first);
    expect(readFileSync(join(playDir(t.f, ref), "feedback", all[3]!), "utf8")).toContain("FIRST-BUDGET");
    expect(readFileSync(join(playDir(t.f, ref), "feedback", all.at(-1)!), "utf8")).toContain("SECOND-BUDGET");
  }, 120_000);

  test("the Build prompt tells the agent the newest fix list is the one to act on", () => {
    expect(readFileSync(join(import.meta.dir, "..", "prompts", "stages", "build.md"), "utf8")).toContain("newest");
  });
});

describe("the Audit loop comes from finding severities (GREE-14 #20)", () => {
  const audit = (verdict: string, findings: object[]): Override => async (ctx) => {
    const r = await scripted.runStage(ctx);
    writeFileSync(join(ctx.dir, "audit.json"), JSON.stringify({ verdict, findings }));
    return r;
  };

  test("changes_requested with only suggestions is a validation error, not a loop that spends Build on suggestions", async () => {
    t = tempFactory();
    const ref = await toGateA();
    const suggestion = { area: "simplify", severity: "suggestion", finding: "two nodes could be one" };
    const play = await advance(t.f, ref, { runner: withOverrides({ audit: audit("changes_requested", [suggestion]) }), maxSteps: 30 });
    expect(play).toMatchObject({ stage: "audit", status: "manual", buildLoops: 0 });
    expect(play.attempts.at(-1)!.errors.join(" ")).toContain("changes_requested");
  }, 60_000);

  test("suggestions and needs-a-human findings beside a blocker stay out of the fix list, in the loop and in accept alike", async () => {
    t = tempFactory();
    const ref = await toGateA();
    const findings = [
      { area: "simplify", severity: "suggestion", finding: "two nodes could be one" },
      { area: "safety", severity: "blocker", finding: "email waterfall runs before suppression", fix: "move it after" },
      { area: "style", severity: "needs_human", finding: "pick the sender name" },
    ];
    let play = await advance(t.f, ref, { runner: withOverrides({ audit: audit("changes_requested", findings) }), maxSteps: 30 });
    expect(play).toMatchObject({ stage: "audit", status: "manual", buildLoops: 0 });
    play = acceptFindings(t.f, ref, { comment: "Sender is Sam; fix the waterfall", by: "sam" });
    expect(play).toMatchObject({ stage: "build", buildLoops: 1 });
    const fixList = readFileSync(join(playDir(t.f, ref), "feedback", feedbackFiles(ref, "audit-").at(-1)!), "utf8");
    expect(fixList).toContain("email waterfall runs before suppression");
    expect(fixList).not.toContain("two nodes could be one");
    expect(fixList).not.toContain("pick the sender name");
  }, 60_000);
});

test("a row Greenware wrote and someone uploaded never passes Verify, whichever read of the test rows fails (ORCHID-775)", async () => {
  t = tempFactory();
  const ref = await toGateA();
  // The rows the scripted Verify ran, as Clay shows them after a CSV upload of ones Greenware wrote.
  let failAt = 0;
  const path = join(t.f.root, ".greenware", "twin", "state.json");
  const was = new Map<string, string>();
  const uploaded: Override = async (ctx) => {
    // Back to their own origins first: no test saves the rows of a CSV that an agent uploaded.
    writeFileSync(path, JSON.stringify(JSON.parse(readFileSync(path, "utf8")), (key, value) => {
      if (key === "testRows") for (const row of value) row.origin = was.get(row.id) ?? row.origin;
      return value;
    }));
    const r = await scripted.runStage(ctx);
    const state = JSON.parse(readFileSync(path, "utf8"));
    const wrote: unknown[] = [];
    JSON.stringify(state, (key, value) => {
      if (key === "testRows") for (const row of value) was.set(row.id, was.get(row.id) ?? row.origin), (row.origin = "csv"), wrote.push(row.inputs);
      return value;
    });
    writeFileSync(path, JSON.stringify(state));
    const dir = join(t.f.root, ".greenware", "invented-rows");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${sha256([refString(ref)])}.json`), JSON.stringify(wrote));
    injectFault(t.f.root, { command: "workflows test-data list", kind: "error", exitCode: 1, code: "bad", message: "no", skip: failAt });
    return r;
  };
  await advance(t.f, ref, { runner: withOverrides({ verify: uploaded }), maxSteps: 1 });
  const said: string[] = [];
  for (failAt = 0; failAt < 4; failAt++) {
    clearFaults(t.f.root);
    savePlay(t.f, { ...loadPlay(t.f, ref), stage: "verify", status: "ready" });
    const play = await advance(t.f, ref, { runner: withOverrides({ verify: uploaded }), maxSteps: 1 });
    expect([failAt, play.stage, play.attempts.at(-1)!.outcome]).toEqual([failAt, "verify", "flawed"]);
    said.push(play.attempts.at(-1)!.errors.join());
  }
  expect(said[0]).toContain("Cannot read the test dataset");
  expect(said[3]).toContain("Greenware wrote in test-rows/, uploaded as a CSV");
}, 60_000);
