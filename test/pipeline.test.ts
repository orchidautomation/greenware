import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, EXIT_BUDGET } from "../src/clay/clayx.ts";
import { planLeavesOut } from "../src/core/leaves-out.ts";
import { holdDrafts } from "../src/core/draft-lock.ts";
import { acceptFindings, advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { Contract } from "../src/core/schemas.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, decideShown, metered, type TempFactory, tempFactory } from "./helpers.ts";
import { snapshotOf } from "../src/core/snapshot.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

const scripted = new ScriptedRunner("lookalikes");

async function toGateA() {
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-01" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Exercise the twin with the available holdout data" });
  return ref;
}

/** The play's fix lists for a stage, oldest first: they are named by time, not by loop count. */
function fixLists(ref: { client: string; id: string }, prefix: string): string[] {
  return readdirSync(join(playDir(t.f, ref), "feedback")).filter((x) => x.startsWith(prefix)).sort();
}

/** Use the scripted runner, but swap in a custom implementation for selected stages. */
function withOverrides(over: Partial<Record<string, (ctx: StageContext) => Promise<{ ok: boolean; error?: string }>>>): Runner {
  return {
    name: "scripted+",
    runStage: (ctx) => (over[ctx.stage] ? over[ctx.stage]!(ctx) : scripted.runStage(ctx)),
  };
}

describe("the full factory on the Clay twin", () => {
  test("idea → Gate A → Build → Verify → Audit → Gate B → Publish → Document → done", async () => {
    t = tempFactory();
    const ref = await toGateA();
    let play = await advance(t.f, ref, { runner: scripted });
    expect(play.stage).toBe("gate_b");
    expect(play.status).toBe("gate");
    expect(play.statusMessage).toContain("1 not confirmed"); // no gold data, so the backtest is unverified, shown at Gate B
    const dir = playDir(t.f, ref);
    const snap = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8"));
    expect(snap.workflowId).toStartWith("wf_");
    expect(existsSync(join(dir, "workflow.built.mmd"))).toBe(true);
    const contract = Contract.parse(JSON.parse(readFileSync(join(dir, "contract.json"), "utf8")));
    expect(contract.assertions.map((a) => a.status)).toEqual(["passed", "unverified", "passed", "passed"]);
    expect(metered(t.f, ref).credits).toBeGreaterThan(0); // metered from Verify's test runs
    expect(play.spend.estimatedCredits).toBe(snap.estimatedCredits.data); // from estimate-credits on the built draft
    expect(play.spend.estimatedActionCredits).toBe(snap.estimatedCredits.action);

    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
    play = await advance(t.f, ref, { runner: scripted });
    expect(play.status).toBe("done");
    const published = JSON.parse(readFileSync(join(dir, "published.json"), "utf8"));
    // The tested draft, with golive.md's one edit on top.
    expect(published.goLive).toMatchObject({ testedSnapshotId: snap.snapshotId, edits: [{ readBack: "live" }] });
    expect(published.sequencesLaunched).toBe(false);
    // Whom this version leaves out, whatever is planned after it.
    expect(published.leavesOut).toEqual(JSON.parse(JSON.stringify(planLeavesOut(t.f, ref))));
    expect(readFileSync(join(dir, "ops.md"), "utf8")).toContain("--no-launch-sequences");
    expect(existsSync(join(dir, "deliverables", "README.md"))).toBe(true);
  }, 30_000);

  test("the builder never sees holdouts; the verifier does", async () => {
    t = tempFactory({ gold: true });
    // The twin's seed rows differ from the helper's gold rows, as live ones can; give the backtest rows that overlap.
    writeFileSync(join(t.f.root, "clients", "acme", "gold", "closed_won.csv"), "domain,close_date\nnorthwind.example,2026-11-01\nglobex.example,2026-11-02\ninitech.example,2026-11-03\n");
    const ref = await toGateA();
    const seen: Record<string, boolean> = {};
    const runner = withOverrides({});
    const spy: Runner = {
      name: "spy",
      runStage: async (ctx) => {
        seen[ctx.stage] = existsSync(join(ctx.dir, ".greenware", "context", "client", "gold", "closed_won.csv"));
        return runner.runStage(ctx);
      },
    };
    const play = await advance(t.f, ref, { runner: spy });
    expect(seen.build).toBe(false);
    expect(seen.verify).toBe(true);
    expect(play.statusMessage).not.toContain("unverified"); // with gold, the backtest got a verdict
  }, 30_000);

  test("an invalid graph makes Build flawed with the validator's messages (the engine checks, not the agent)", async () => {
    t = tempFactory();
    const ref = await toGateA();
    const runner = withOverrides({
      build: async (ctx) => {
        const r = clayx(["workflows", "create", "--name", "x"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "build", play: ctx.play, mode: "twin" });
        const wf = (r.json as { id: string }).id;
        writeFileSync(join(ctx.dir, "build.json"), JSON.stringify({ workflowId: wf, workflowName: "x", triggerIds: ["t"], nodes: [{ id: "n", name: "n", nodeType: "tool" }] }));
        writeFileSync(join(ctx.dir, "build.md"), "## Built\nx\n## Deviations from plan\nnone\n## Open issues\nnone\n");
        return { ok: true };
      },
    });
    const play = await advance(t.f, ref, { runner });
    expect(play.status).toBe("manual");
    const errs = play.attempts.filter((a) => a.stage === "build").flatMap((a) => a.errors);
    expect(errs.some((e) => e.includes("graph validate: something it needs is missing (Clay's own words: gw show acme/"))).toBe(true);
  }, 30_000);

  test("a node update that is never read back fails Build (incomingEdges is replaced wholesale)", async () => {
    t = tempFactory();
    const ref = await toGateA();
    const runner = withOverrides({
      build: async (ctx) => {
        const r = await scripted.runStage(ctx);
        const b = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8"));
        // An extra update with no read-back afterwards.
        clayx(["workflows", "nodes", "update", b.workflowId, b.nodes[0].id, "--input", '{"name":"renamed"}'], { factory: t.f, client: loadClient(t.f, "acme"), stage: "build", play: ctx.play, mode: "twin" });
        return r;
      },
    });
    const play = await advance(t.f, ref, { runner, maxSteps: 1 });
    expect(play.status).toBe("ready"); // flawed → retry
    expect(play.attempts.at(-1)!.errors.join(" ")).toContain("never read back");
  }, 30_000);

  test("a failed verification sends the play back to Build with the fix list, then stops after the loop budget", async () => {
    t = tempFactory();
    const ref = await toGateA();
    const failingVerify = async (ctx: StageContext) => {
      const r = await scripted.runStage(ctx);
      const p = join(ctx.dir, "verification.json");
      const v = JSON.parse(readFileSync(p, "utf8"));
      v.verdicts[2] = { id: "A3", status: "failed", evidence: "customer acme.com surfaced", fix: "suppress CRM customers before fit" };
      writeFileSync(p, JSON.stringify(v));
      return r;
    };
    const play = await advance(t.f, ref, { runner: withOverrides({ verify: failingVerify }), maxSteps: 30 });
    expect(play.status).toBe("manual");
    expect(play.buildLoops).toBe(3);
    const fb = readFileSync(join(playDir(t.f, ref), "feedback", fixLists(ref, "verify-")[0]!), "utf8");
    expect(fb).toContain("suppress CRM customers before fit");
    expect(play.attempts.filter((a) => a.stage === "build").length).toBe(4); // the first build and three fix rounds
  }, 30_000);

  test("an audit with blockers loops to Build; suggestions alone do not", async () => {
    t = tempFactory();
    const ref = await toGateA();
    let audits = 0;
    const audit = async (ctx: StageContext) => {
      const r = await scripted.runStage(ctx);
      audits++;
      if (audits === 1) {
        writeFileSync(join(ctx.dir, "audit.json"), JSON.stringify({ verdict: "changes_requested", findings: [{ area: "safety", severity: "blocker", finding: "email waterfall runs before suppression", fix: "move it after" }] }));
      }
      return r;
    };
    const play = await advance(t.f, ref, { runner: withOverrides({ audit }), maxSteps: 30 });
    expect(play.stage).toBe("gate_b");
    expect(play.buildLoops).toBe(1);
    expect(readFileSync(join(playDir(t.f, ref), "feedback", fixLists(ref, "audit-")[0]!), "utf8")).toContain("email waterfall runs before suppression");
  }, 30_000);

  test("a workspace that requires approval to publish: Gate B consent approves exactly that publish", async () => {
    t = tempFactory();
    const ref = await toGateA();
    await advance(t.f, ref, { runner: scripted });
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
    process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
    try {
      const play = await advance(t.f, ref, { runner: scripted });
      expect(play.statusMessage ?? "").toBe("");
      expect(play.status).toBe("done");
      const published = JSON.parse(readFileSync(join(playDir(t.f, ref), "published.json"), "utf8"));
      const snap = JSON.parse(readFileSync(join(playDir(t.f, ref), "snapshot.json"), "utf8"));
      expect(published.goLive).toMatchObject({ testedSnapshotId: snap.snapshotId, edits: [{ readBack: "live" }] });
      const ledger = readFileSync(join(t.f.root, "clients", "acme", "ledger.jsonl"), "utf8");
      expect(ledger).toContain('"approvals","approve"');
    } finally {
      delete process.env.GW_TWIN_PUBLISH_APPROVAL;
    }
  }, 30_000);

  test("only the Publish stage, with Gate B approved, may approve a publish request", async () => {
    t = tempFactory();
    const ref = await toGateA();
    await advance(t.f, ref, { runner: scripted });
    const snap = JSON.parse(readFileSync(join(playDir(t.f, ref), "snapshot.json"), "utf8"));
    const req = `aar_twinpub${snap.workflowId.slice(3)}`;
    const o = { factory: t.f, client: loadClient(t.f, "acme"), play: ref, mode: "twin" as const };
    // Before Gate B: refused even for the Publish stage; Verify can never approve a publish.
    const r0 = clayx(["approvals", "approve", req], { ...o, stage: "publish" });
    expect(r0.stderr).toContain("Gate B is not approved");
    expect(clayx(["approvals", "approve", req], { ...o, stage: "verify" }).stderr).toContain("Verify may not approve credit spend");
    expect(clayx(["approvals", "approve", req, "--always-allow"], { ...o, stage: "publish" }).stderr).toContain("standing rules");
    // The approval is what puts the workflow live, so it waits for a test elsewhere that counts on nothing being live.
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
    const approve = () => clayx(["approvals", "approve", req], { ...o, stage: "publish", draftWaitMs: 0 });
    const published = () => (clayx(["workflows", "get", snap.workflowId], { ...o, stage: "publish" }).json as { publishedSnapshotId: string | null }).publishedSnapshotId;
    // Gate B isn't enough: the request has to be one that this play's own publish got.
    expect(approve().stderr).toContain("Greenware has no record that approval request");
    process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
    try {
      expect(clayx(["workflows", "publish", snap.workflowId, "--no-launch-sequences"], { ...o, stage: "publish" }).stderr).toContain(req);
    } finally {
      delete process.env.GW_TWIN_PUBLISH_APPROVAL;
    }
    // With all of that in place it is still only the Publish stage's to approve, and nobody saves a rule for it.
    for (const stage of ["build", "verify", "audit", "document"] as const) expect([stage, clayx(["approvals", "approve", req], { ...o, stage }).exitCode]).toEqual([stage, 77]);
    expect(clayx(["approvals", "approve", req, "--always-allow"], { ...o, stage: "publish" }).stderr).toContain("standing rules");
    expect(published()).toBeNull();
    const hold = holdDrafts(t.f, "acme", "test", ["wf_other", "signals"], 0);
    if ("busy" in hold) throw new Error("nothing else holds it");
    expect(approve().stderr).toContain("draft_busy");
    expect(published()).toBeNull();
    // A test that saves nothing to Audiences doesn't mind.
    hold.narrow(["wf_other"]);
    expect(approve().stderr).toBe("");
    expect(published()).toBe(snap.snapshotId);
    hold.release();
  }, 30_000);

  test("gw accept: a person accepts what Audit stopped on and the play goes to Gate B, noted there", async () => {
    t = tempFactory();
    const ref = await toGateA();
    const audit = async (ctx: StageContext) => {
      const r = await scripted.runStage(ctx);
      writeFileSync(join(ctx.dir, "audit.json"), JSON.stringify({ verdict: "pass", findings: [{ area: "safety", severity: "needs_human", finding: "budget counts data credits only" }] }));
      return r;
    };
    let play = await advance(t.f, ref, { runner: withOverrides({ audit }), maxSteps: 20 });
    expect(play.status).toBe("manual");
    expect(() => acceptFindings(t.f, ref, { comment: " " })).toThrow(/needs a comment/);
    acceptFindings(t.f, ref, { comment: "Data plus action is fine at batch 10.", by: "sam" });
    play = loadPlay(t.f, ref);
    expect(play.stage).toBe("gate_b");
    expect(play.statusMessage).toContain("1 finding accepted by a person");
    expect(readdirSync(join(playDir(t.f, ref), "feedback")).some((x) => x.startsWith("accepted-audit-"))).toBe(true);
    // Not stopped: refused.
    expect(() => acceptFindings(t.f, ref, { comment: "x" })).toThrow(/accept applies to a play that Verify or Audit stopped/);
  }, 30_000);

  test("gw accept at Verify rules only on what needs a person: fixable failures still go back to Build, with the ruling", async () => {
    t = tempFactory();
    const ref = await toGateA();
    const verify = async (ctx: StageContext) => {
      const r = await scripted.runStage(ctx);
      const v = JSON.parse(readFileSync(join(ctx.dir, "verification.json"), "utf8"));
      v.verdicts[0] = { ...v.verdicts[0], status: "failed", fix: "Send lookup-failed candidates to a held outcome", evidence: "dropped silently" };
      v.verdicts[1] = { ...v.verdicts[1], status: "failed", needsHuman: true, fix: "Accept or reject the 180-credit test overrun", evidence: "over the test ceiling" };
      writeFileSync(join(ctx.dir, "verification.json"), JSON.stringify(v));
      return r;
    };
    let play = await advance(t.f, ref, { runner: withOverrides({ verify }), maxSteps: 20 });
    expect(play.status).toBe("manual");
    expect(play.statusMessage).toContain("180-credit test overrun");
    play = acceptFindings(t.f, ref, { comment: "Overrun accepted: simulated credits. Test allowance 200.", by: "sam" });
    expect(play.stage).toBe("build");
    expect(play.statusMessage).toContain("Back to Build: 1 verify finding to fix");
    const fb = readdirSync(join(playDir(t.f, ref), "feedback")).find((x) => x.startsWith("verify-"))!;
    const text = readFileSync(join(playDir(t.f, ref), "feedback", fb), "utf8");
    expect(text).toContain("Send lookup-failed candidates to a held outcome"); // the fixable defect isn't waved through
    expect(text).toContain("Test allowance 200"); // and Build sees the person's ruling
    expect(text).not.toContain("Accept or reject the 180-credit");
  }, 30_000);

  test("gw accept at Audit: a ruling on the needs-a-human finding still sends blockers back to Build", async () => {
    t = tempFactory();
    const ref = await toGateA();
    const audit = async (ctx: StageContext) => {
      const r = await scripted.runStage(ctx);
      writeFileSync(
        join(ctx.dir, "audit.json"),
        JSON.stringify({
          verdict: "changes_requested",
          findings: [
            { area: "safety", severity: "needs_human", finding: "budget counts data credits only" },
            { area: "prompts", severity: "blocker", finding: "Claygent prompt has no output schema", fix: "add one" },
          ],
        }),
      );
      return r;
    };
    await advance(t.f, ref, { runner: withOverrides({ audit }), maxSteps: 20 });
    const play = acceptFindings(t.f, ref, { comment: "Data credits only is fine here.", by: "sam" });
    expect(play.stage).toBe("build");
    const fb = readdirSync(join(playDir(t.f, ref), "feedback")).find((x) => x.startsWith("audit-"))!;
    expect(readFileSync(join(playDir(t.f, ref), "feedback", fb), "utf8")).toContain("no output schema → add one");
  }, 30_000);

  test("gw accept --fix at Verify: the named needs-a-human finding goes to Build with the ruling, the other waits unruled until a person accepts it, and Gate B lists both", async () => {
    t = tempFactory();
    const ref = await toGateA();
    let runs = 0;
    const ids: string[] = [];
    const verify = async (ctx: StageContext) => {
      const r = await scripted.runStage(ctx);
      if (runs++ > 0) return r;
      const v = JSON.parse(readFileSync(join(ctx.dir, "verification.json"), "utf8"));
      v.verdicts[0] = { ...v.verdicts[0], status: "failed", needsHuman: true, fix: "Decide whether lookup-failed candidates are held or dropped", evidence: "dropped silently" };
      v.verdicts[1] = { ...v.verdicts[1], status: "failed", needsHuman: true, fix: "Accept or reject the 180-credit test overrun", evidence: "over the test ceiling" };
      ids.push(v.verdicts[0].id, v.verdicts[1].id);
      writeFileSync(join(ctx.dir, "verification.json"), JSON.stringify(v));
      return r;
    };
    let play = await advance(t.f, ref, { runner: withOverrides({ verify }), maxSteps: 20 });
    const [held, overrun] = ids as [string, string];
    expect(play.status).toBe("manual");
    expect(play.statusMessage).toContain(`${held}: Decide whether lookup-failed candidates`);
    play = acceptFindings(t.f, ref, { comment: "Hold them for review.", by: "sam", fix: [held.toLowerCase()] });
    expect(play.stage).toBe("build");
    expect(play.buildLoops).toBe(1);
    expect(play.statusMessage).toContain("Back to Build: 1 verify finding to fix");
    expect(play.accepted).toBeUndefined(); // the overrun isn't ruled on
    expect(play.unruled?.map((u) => u.finding)).toEqual([overrun]);
    const feedback = join(playDir(t.f, ref), "feedback");
    const toBuild = readFileSync(join(feedback, fixLists(ref, "verify-")[0]!), "utf8");
    expect(toBuild).toContain(`- ${held}: Decide whether lookup-failed candidates are held or dropped`);
    expect(toBuild).toContain("Hold them for review"); // Build sees the ruling
    expect(toBuild).not.toContain("180-credit"); // the unruled finding is not a fix
    const ruling = readFileSync(join(feedback, readdirSync(feedback).find((x) => x.startsWith("accepted-verify-"))!), "utf8");
    expect(ruling).toContain(`Sent back to Build to fix:\n- ${held}: Decide whether`);
    expect(ruling).toContain(`Not ruled on (still waiting for a person; not accepted):\n- ${overrun}: Accept or reject the 180-credit test overrun`);

    // The rebuilt draft passes every assertion, but the overrun still has no ruling: Verify stops on it again.
    play = await advance(t.f, ref, { runner: withOverrides({ verify }), maxSteps: 20 });
    expect(play).toMatchObject({ stage: "verify", status: "manual" });
    expect(play.statusMessage).toContain(`${overrun}: Accept or reject the 180-credit test overrun (raised on an earlier draft and still unruled)`);
    play = acceptFindings(t.f, ref, { comment: "The overrun is simulated credits; allowance 200.", by: "sam" });
    expect(play.unruled).toBeUndefined();
    play = await advance(t.f, ref, { runner: withOverrides({ verify }), maxSteps: 20 });
    expect(play.stage).toBe("gate_b");
    expect(play.accepted).toMatchObject([{ finding: overrun, stage: "verify", text: `Verify ${overrun}: Accept or reject the 180-credit test overrun (raised on an earlier draft and still unruled) (sam: The overrun is simulated credits; allowance 200.)` }]);
    expect(play.fixed).toMatchObject([{ finding: held, stage: "verify", text: `Verify ${held}: Decide whether lookup-failed candidates are held or dropped (sam: Hold them for review.)` }]);
    // The acceptance was made on the draft Gate B approves, so it shows there.
    expect(play.accepted![0]!.snapshotId).toBe(snapshotOf(t.f, play)!.snapshotId);
    expect(play.statusMessage).toContain("1 finding accepted by a person");
    // The rebuilt draft passed the held finding before Verify stopped on the unruled one: the fix is confirmed on it.
    expect(play.fixed).toMatchObject([{ finding: held, state: "fixed", fixedAt: snapshotOf(t.f, play)!.snapshotId }]);
    expect(play.statusMessage).toContain("1 fixed on a person's ruling, confirmed by a later passing run");
  }, 60_000);

  /** Audit's first run returns the end-to-end case from #16: changes_requested, three needs_human findings Build can fix, no blocker. */
  function auditNeedsHuman() {
    let runs = 0;
    return async (ctx: StageContext) => {
      const r = await scripted.runStage(ctx);
      if (runs++ > 0) return r;
      writeFileSync(
        join(ctx.dir, "audit.json"),
        JSON.stringify({
          verdict: "changes_requested",
          findings: [
            { area: "style", severity: "suggestion", finding: "node names mix cases" },
            { area: "prompts", severity: "needs_human", finding: "no candidate can reach qualified: fit caps at 20, threshold 60" },
            { area: "safety", severity: "needs_human", finding: "the write node stamps records whose lookup failed" },
            { area: "safety", severity: "needs_human", finding: "trigger batch size not applied", fix: "set batch size 10" },
          ],
        }),
      );
      return r;
    };
  }

  test("gw accept --fix all at Audit: needs-a-human findings with no blocker go back to Build with the ruling, then Gate B shows them fixed", async () => {
    t = tempFactory();
    const ref = await toGateA();
    let play = await advance(t.f, ref, { runner: withOverrides({ audit: auditNeedsHuman() }), maxSteps: 20 });
    expect(play.status).toBe("manual");
    expect(play.statusMessage).toBe(
      "Needs a human: F2: [prompts] no candidate can reach qualified: fit caps at 20, threshold 60 · F3: [safety] the write node stamps records whose lookup failed · F4: [safety] trigger batch size not applied → set batch size 10",
    );
    expect(() => acceptFindings(t.f, ref, { comment: " ", fix: "all" })).toThrow(/your ruling, which Build follows/);
    play = acceptFindings(t.f, ref, { comment: "All three are build defects: fix them.", by: "sam", fix: "all" });
    expect(play.stage).toBe("build");
    expect(play.buildLoops).toBe(1);
    expect(play.statusMessage).toContain("Back to Build: 3 audit findings to fix");
    const toBuild = readFileSync(join(playDir(t.f, ref), "feedback", fixLists(ref, "audit-")[0]!), "utf8");
    expect(toBuild).toContain("All three are build defects: fix them.");
    expect(toBuild).toContain("- F2: [prompts] no candidate can reach qualified");
    expect(toBuild).toContain("- F3: [safety] the write node stamps records whose lookup failed");
    expect(toBuild).toContain("- F4: [safety] trigger batch size not applied → set batch size 10");
    expect(toBuild).not.toContain("node names mix cases"); // a suggestion is not a fix

    play = await advance(t.f, ref, { runner: scripted, maxSteps: 20 });
    expect(play.stage).toBe("gate_b");
    expect(play.statusMessage).toContain("3 fixed on a person's ruling");
    expect(play.statusMessage).not.toContain("accepted by a person");
    expect(play.fixed?.map((x) => [x.text.split(":")[0], x.state])).toEqual([["Audit F2", "fixed"], ["Audit F3", "fixed"], ["Audit F4", "fixed"]]);
  }, 30_000);

  test("gw accept --fix is refused, with nothing recorded, for an id the stage didn't stop on or when no build loop is left; accepting still works", async () => {
    t = tempFactory();
    const ref = await toGateA();
    await advance(t.f, ref, { runner: withOverrides({ audit: auditNeedsHuman() }), maxSteps: 20 });
    const feedback = join(playDir(t.f, ref), "feedback");
    const recorded = () => (existsSync(feedback) ? readdirSync(feedback).filter((x) => x.startsWith("accepted-")) : []);

    expect(() => acceptFindings(t.f, ref, { comment: "fix it", fix: ["F2", "F9"] })).toThrow("--fix takes all or ids of the findings Audit raised (needs a person: F2, F3, F4); F9 isn't one");
    expect(() => acceptFindings(t.f, ref, { comment: "fix it", fix: ["F1"] })).toThrow(/F1 isn't one/); // a suggestion was never stopped on
    expect(() => acceptFindings(t.f, ref, { comment: "fix it", fix: [] })).toThrow(/--fix takes all or ids/);

    // With every loop spent there is nowhere to send them, so --fix is refused rather than recorded as fixed.
    savePlay(t.f, { ...loadPlay(t.f, ref), buildLoops: t.f.config.maxBuildLoops });
    expect(() => acceptFindings(t.f, ref, { comment: "fix it", fix: "all" })).toThrow(/has no build loop left \(3 used, maxBuildLoops 3\)/);
    let play = loadPlay(t.f, ref);
    expect(play).toMatchObject({ stage: "audit", status: "manual", buildLoops: 3 });
    expect(play.fixed).toBeUndefined();
    expect(recorded()).toEqual([]);

    play = acceptFindings(t.f, ref, { comment: "Ship as is; we tune scoring after launch.", by: "sam" });
    expect(play.stage).toBe("gate_b");
    expect(play.statusMessage).toContain("3 findings accepted by a person");
    expect(play.accepted?.map((x) => x.text.split(":")[0])).toEqual(["Audit F2", "Audit F3", "Audit F4"]);
    expect(recorded()).toHaveLength(1);
  }, 30_000);

  test("AC9: publish is refused when the draft changed after Gate B", async () => {
    t = tempFactory();
    const ref = await toGateA();
    await advance(t.f, ref, { runner: scripted });
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
    const snap = JSON.parse(readFileSync(join(playDir(t.f, ref), "snapshot.json"), "utf8"));
    // Someone edits the draft after approval (in the Clay UI, say).
    const b = JSON.parse(readFileSync(join(playDir(t.f, ref), "build.json"), "utf8"));
    clayx(["workflows", "nodes", "update", snap.workflowId, b.nodes[0].id, "--input", '{"name":"edited after approval"}'], { factory: t.f, client: loadClient(t.f, "acme"), stage: "build", mode: "twin", play: ref });
    const play = await advance(t.f, ref, { runner: scripted });
    expect(play.stage).toBe("publish");
    expect(play.status).toBe("blocked");
    expect(play.statusMessage).toContain("the draft changed after Gate B");
  }, 30_000);

  test("spend commands stop at the play's credit budget", () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", "lookalikes");
    const o = { factory: t.f, client: loadClient(t.f, "acme"), stage: "verify" as const, play: ref, mode: "twin" as const };
    const created = clayx(["workflows", "create", "--name", "Budget test"], { ...o, stage: "build" });
    const wf = (created.json as { id: string }).id;
    const play = loadPlay(t.f, ref);
    savePlay(t.f, { ...play, spend: { ...play.spend, actualCredits: 500 } });
    const r = clayx(["workflows", "test-data", "run", wf, "--rows", "wfts_x"], o);
    expect(r.exitCode).toBe(EXIT_BUDGET);
    expect(r.stderr).toContain("budget_exhausted");
  }, 30_000);
});

test("gw retry --from build restarts a manual play after Gate A with a fresh loop budget, but never before an approved gate", async () => {
  t = tempFactory();
  const { resetForRetry } = await import("../src/core/engine.ts");
  const ref = await toGateA();
  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "verify", status: "manual", buildLoops: 3 });
  expect(() => resetForRetry(t.f, ref, "plan")).toThrow(/undo an approved gate/);
  const p = resetForRetry(t.f, ref, "build");
  expect(p.stage).toBe("build");
  expect(p.status).toBe("ready");
  expect(p.buildLoops).toBe(0);
}, 30_000);
