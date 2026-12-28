import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { acceptFindings, advance, resetForRetry } from "../src/core/engine.ts";
import { approvalPath, reopenGate } from "../src/core/gates.ts";
import { readLedger } from "../src/core/ledger.ts";
import { loadClient } from "../src/core/factory.ts";
import { nextStep } from "../src/core/next.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { STAGE_DISALLOWED_TOOLS } from "../src/runner/headless.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, decideShown, rewriteOutputs, type TempFactory, tempFactory } from "./helpers.ts";
import { editTwin } from "./twin-post-publish.ts";

// ORCHID-308 (#160): `gw accept --fix` sends a Build-fixable finding back without ruling on the needs-a-human ones,
// and a needs-a-human finding it doesn't name stays unruled until a person rules on it.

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

/** Audit's first run raises a blocker (F1), two needs-a-human findings (F2, F3) and a suggestion (F4); later runs pass clean. */
function auditFirstRun(): Runner {
  let runs = 0;
  return {
    name: "scripted+",
    runStage: async (ctx: StageContext) => {
      const r = await scripted.runStage(ctx);
      if (ctx.stage !== "audit") return r;
      writeFileSync(
        join(ctx.dir, "audit.json"),
        JSON.stringify(
          runs++ > 0
            ? { verdict: "pass", findings: [] }
            : {
                verdict: "changes_requested",
                findings: [
                  { area: "prompts", severity: "blocker", finding: "Claygent prompt has no output schema", fix: "add one" },
                  { area: "safety", severity: "needs_human", finding: "budget counts data credits only" },
                  { area: "style", severity: "needs_human", finding: "pick the sender name" },
                  { area: "simplify", severity: "suggestion", finding: "two nodes could be one" },
                ],
              },
        ),
      );
      return r;
    },
  };
}

const feedback = (ref: PlayRef, prefix: string) => {
  const dir = join(playDir(t.f, ref), "feedback");
  return existsSync(dir) ? readdirSync(dir).filter((x) => x.startsWith(prefix)).sort() : [];
};
const read = (ref: PlayRef, name: string) => readFileSync(join(playDir(t.f, ref), "feedback", name), "utf8");

describe("gw accept --fix with a Build-fixable finding beside needs-a-human ones (#160)", () => {
  test("--fix F1 sends only the Build-fixable failure; F2 and F3 stay unruled and stop Audit again, even when it doesn't raise them", async () => {
    t = tempFactory();
    const ref = await toGateA();
    const runner = auditFirstRun();
    let play = await advance(t.f, ref, { runner, maxSteps: 30 });
    expect(play).toMatchObject({ stage: "audit", status: "manual", buildLoops: 0 });

    play = acceptFindings(t.f, ref, { comment: "Add the output schema; I'll rule on the budget and sender after", fix: ["f1"], by: "sam" });
    // Back to Build with the Build-fixable failure only: no ruling recorded on F2 or F3, and no gate approved.
    expect(play).toMatchObject({ stage: "build", status: "ready", buildLoops: 1 });
    expect(play.accepted).toBeUndefined();
    expect(play.fixed).toBeUndefined();
    expect(play.unruled?.map((u) => [u.stage, u.finding, u.findingText])).toEqual([
      ["audit", "F2", "[safety] budget counts data credits only"],
      ["audit", "F3", "[style] pick the sender name"],
    ]);
    expect(existsSync(approvalPath(t.f, ref, "B"))).toBe(false);
    const toBuild = read(ref, feedback(ref, "audit-").at(-1)!);
    expect(toBuild).toContain("no output schema → add one");
    expect(toBuild).not.toContain("budget counts data credits only");
    expect(toBuild).not.toContain("pick the sender name");
    const ruling = read(ref, feedback(ref, "accepted-audit-").at(-1)!);
    expect(ruling).not.toContain("Accepted as they are");
    expect(ruling).toContain("Not ruled on (still waiting for a person; not accepted):\n- F2: [safety] budget counts data credits only\n- F3: [style] pick the sender name");

    // The next Audit passes clean and doesn't raise F2 or F3: they still wait for a person, so the play stops, not at Gate B.
    play = await advance(t.f, ref, { runner, maxSteps: 30 });
    expect(play).toMatchObject({ stage: "audit", status: "manual" });
    expect(play.statusMessage).toBe(
      "Needs a human: F2: [safety] budget counts data credits only (raised on an earlier draft and still unruled) · F3: [style] pick the sender name (raised on an earlier draft and still unruled)",
    );

    // A person rules on them: accepted, the list empties, and the play reaches Gate B.
    play = acceptFindings(t.f, ref, { comment: "Data credits only is fine; the sender is Sam", by: "sam" });
    expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(play.unruled).toBeUndefined();
    expect(play.accepted?.map((x) => [x.finding, x.snapshotId])).toEqual([["F2", snapshotOf(t.f, play)!.snapshotId], ["F3", snapshotOf(t.f, play)!.snapshotId]]);

    // Gate B refuses approval while any finding is unruled (a guard beside the stop), and records nothing.
    savePlay(t.f, { ...loadPlay(t.f, ref), unruled: [{ finding: "F3", stage: "audit", findingText: "[style] pick the sender name", snapshotId: null }] });
    expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts" })).toThrow(
      /Gate B: Audit F3: \[style\] pick the sender name has no ruling: a gw accept --fix named other findings.*gw reject acme\/lookalikes-01 --gate B --to verify/,
    );
    expect(existsSync(approvalPath(t.f, ref, "B"))).toBe(false);
  }, 180_000);

  test("refusals record nothing: an unknown id, a suggestion's id, an already-ruled finding, and a ruling from a stage session", async () => {
    t = tempFactory();
    const ref = await toGateA();
    const play = await advance(t.f, ref, { runner: auditFirstRun(), maxSteps: 30 });
    expect(play).toMatchObject({ stage: "audit", status: "manual" });
    const before = readFileSync(join(playDir(t.f, ref), "state.json"), "utf8");

    expect(() => acceptFindings(t.f, ref, { comment: "fix it", fix: ["F9"], by: "sam" })).toThrow(
      "--fix takes all or ids of the findings Audit raised (needs a person: F2, F3; Build-fixable: F1); F9 isn't one",
    );
    // F4 is a suggestion: neither Build-fixable nor waiting on a person.
    expect(() => acceptFindings(t.f, ref, { comment: "merge the nodes", fix: ["F4"], by: "sam" })).toThrow("F4 isn't one");
    expect(() => acceptFindings(t.f, ref, { comment: "fix it", fix: [" "], by: "sam" })).toThrow("--fix takes all or ids");

    for (const key of ["GW_STAGE", "GW_PLAY", "GW_STAGE_PROOF"]) {
      process.env[key] = key === "GW_PLAY" ? "acme/lookalikes-01" : "audit";
      try {
        expect(() => acceptFindings(t.f, ref, { comment: "Add the output schema", fix: ["F1"], by: "agent" })).toThrow("must be made by a person outside a stage session");
        expect(() => acceptFindings(t.f, ref, { comment: "Data credits only is fine", by: "agent" })).toThrow("must be made by a person outside a stage session");
      } finally {
        delete process.env[key];
      }
    }
    expect(readFileSync(join(playDir(t.f, ref), "state.json"), "utf8")).toBe(before);
    expect(feedback(ref, "accepted-")).toEqual([]);

    // A needs-a-human finding whose acceptance carried onto this draft is already ruled on: --fix refuses it.
    const snapshotId = snapshotOf(t.f, play)!.snapshotId;
    savePlay(t.f, { ...loadPlay(t.f, ref), accepted: [{ finding: "F2", stage: "audit", text: "Audit F2 (sam: fine)", findingText: "[safety] budget counts data credits only", snapshotId }] });
    expect(() => acceptFindings(t.f, ref, { comment: "fix it after all", fix: ["F2"], by: "sam" })).toThrow("F2 is already ruled on for this draft");
    expect(feedback(ref, "accepted-")).toEqual([]);
  }, 120_000);

  test("--fix F2 sends that needs-a-human finding; F3 stays unruled, and the Build-fixable F1 goes back too", async () => {
    t = tempFactory();
    const ref = await toGateA();
    await advance(t.f, ref, { runner: auditFirstRun(), maxSteps: 30 });
    const play = acceptFindings(t.f, ref, { comment: "Count action credits in the budget", fix: ["F2"], by: "sam" });
    expect(play).toMatchObject({ stage: "build", buildLoops: 1 });
    expect(play.accepted).toBeUndefined();
    expect(play.fixed?.map((x) => [x.finding, x.state])).toEqual([["F2", "sent"]]);
    expect(play.unruled?.map((u) => u.finding)).toEqual(["F3"]);
    const toBuild = read(ref, feedback(ref, "audit-").at(-1)!);
    expect(toBuild).toContain("no output schema → add one");
    expect(toBuild).toContain("- F2: [safety] budget counts data credits only");
    expect(toBuild).not.toContain("pick the sender name");
  }, 120_000);

  test("a plain accept still accepts every needs-a-human finding, by name, and sends the Build-fixable one back", async () => {
    t = tempFactory();
    const ref = await toGateA();
    await advance(t.f, ref, { runner: auditFirstRun(), maxSteps: 30 });
    const play = acceptFindings(t.f, ref, { comment: "Data credits only is fine; the sender is Sam", by: "sam" });
    expect(play).toMatchObject({ stage: "build", buildLoops: 1 });
    expect(play.accepted?.map((x) => x.finding)).toEqual(["F2", "F3"]);
    expect(play.unruled).toBeUndefined();
    expect(read(ref, feedback(ref, "audit-").at(-1)!)).toContain("no output schema → add one");
  }, 120_000);
});

describe("a ruling on what Audit found that needs no change to the draft (ORCHID-744)", () => {
  const AGENT = { area: "safety", severity: "needs_human", finding: "nobody has said that the agent only reads", fix: "a person checks the agent in Clay and records it" };
  const BLOCKER = { area: "prompts", severity: "blocker", finding: "Claygent prompt has no output schema", fix: "add one" };
  const REASON = "The agent is on record as read-only now, which is outside the draft.";

  /** Audit raises `findings` once; from then on Build edits nothing, and writes `retestOnly` when there is a reason. */
  async function ruled(findings: object[], reason?: string, fix: "all" | string[] = "all") {
    t = tempFactory();
    const ref = await toGateA();
    const seen: string[] = [];
    let audits = 0;
    let sent = false;
    const runner: Runner = {
      name: "scripted+",
      runStage: async (ctx: StageContext) => {
        seen.push(ctx.stage);
        if (ctx.stage === "build" && sent) {
          rewriteOutputs(ctx.dir, ["build.json", "build.md"]);
          const file = join(ctx.dir, "build.json");
          if (reason) writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), retestOnly: reason }));
          return { ok: true };
        }
        const r = await scripted.runStage(ctx);
        if (ctx.stage === "audit") writeFileSync(join(ctx.dir, "audit.json"), JSON.stringify(audits++ ? { verdict: "pass", findings: [] } : { verdict: "changes_requested", findings }));
        return r;
      },
    };
    expect(await advance(t.f, ref, { runner, maxSteps: 30 })).toMatchObject({ stage: "audit", status: "manual" });
    const before = snapshotOf(t.f, ref)!.snapshotId;
    acceptFindings(t.f, ref, { comment: "I checked the agent in Clay: it only reads", fix, by: "sam" });
    seen.length = 0;
    sent = true;
    return { ref, seen, before, go: () => advance(t.f, ref, { runner, maxSteps: 30 }) };
  }
  const shown = (ref: PlayRef) => gateReviewLines(t.f, loadPlay(t.f, ref), "B").map((l) => l.text.trim()).join("\n");

  test("Build says why the draft stays as it is, Verify and Audit run again, and Gate B names the ruling as one nothing was changed for", async () => {
    const { ref, seen, before, go } = await ruled([AGENT], REASON);
    const list = read(ref, feedback(ref, "audit-").at(-1)!);
    expect(list).toContain("Audit found nothing here that Build has to fix");
    expect(list).toContain('set "retestOnly" in build.json');
    expect(list).toContain("I checked the agent in Clay: it only reads");
    expect(list).not.toContain("Fix every item");
    const play = await go();
    expect(seen).toEqual(["build", "verify", "audit"]);
    expect(play).toMatchObject({ stage: "gate_b", status: "gate", buildLoops: 1 });
    expect(snapshotOf(t.f, ref)!.snapshotId).toBe(before);
    expect(play.fixed).toMatchObject([{ finding: "F1", state: "fixed", kept: { by: "build", reason: REASON } }]);
    expect(play.statusMessage).toContain("1 you ruled on, and the draft wasn't changed for it");
    expect(shown(ref)).toContain("you ruled on this, the draft wasn't changed for it, and a later Audit didn't raise it again: Audit F1: [safety] nobody has said that the agent only reads");
    expect(shown(ref)).toContain("I checked the agent in Clay: it only reads");
    expect(shown(ref)).toContain(`Build says so; nothing has checked it`);
    for (const text of [play.statusMessage!, shown(ref)]) expect(text).not.toContain("fixed on a person's ruling");
  }, 120_000);

  test("a Build that gives no reason stops, and the command it prints takes the same draft through Verify and Audit", async () => {
    const { ref, seen, go } = await ruled([AGENT]);
    const stopped = await go();
    expect(stopped).toMatchObject({ stage: "build", status: "manual" });
    expect(stopped.attempts.at(-1)!.errors.join()).toContain('if the person\'s ruling on Audit\'s findings needs no change to the draft, set "retestOnly" in build.json to why');
    expect(nextStep(t.f, stopped)).toMatchObject({ command: "gw retry acme/lookalikes-01 --from verify", needsHuman: true });
    seen.length = 0;
    resetForRetry(t.f, ref, "verify");
    const play = await go();
    expect(seen).toEqual(["verify", "audit"]);
    expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(play.fixed).toMatchObject([{ finding: "F1", kept: { by: "person" } }]);
    expect(shown(ref)).toContain("You kept the draft as it is");
  }, 120_000);

  const SENDER = { area: "style", severity: "needs_human", finding: "the sender name is not agreed", fix: "pick the sender name" };

  /** Audit's runs raise `audits` in turn, then nothing. Build's runs after the first answer with `builds` in turn: a reason to change nothing, or null for a change to the draft. */
  async function rounds(audits: object[][], builds: (string | null)[]) {
    t = tempFactory();
    const ref = await toGateA();
    let audit = 0;
    let build = -1;
    const runner: Runner = {
      name: "scripted+",
      runStage: async (ctx: StageContext) => {
        const file = join(ctx.dir, "build.json");
        if (ctx.stage === "build" && build++ >= 0) {
          const reason = builds[build - 1];
          if (!reason) {
            const r = await scripted.runStage(ctx);
            const wf = JSON.parse(readFileSync(file, "utf8")).workflowId;
            editTwin(t.f, (x) => { Object.assign(x.workflows[wf]!.nodes.find((n) => n.nodeType === "code" && !n.name.includes("suppress"))!, { description: `Changed in round ${build}` }); });
            return r;
          }
          rewriteOutputs(ctx.dir, ["build.json", "build.md"]);
          writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), retestOnly: reason }));
          return { ok: true };
        }
        const r = await scripted.runStage(ctx);
        if (ctx.stage === "audit") {
          const findings = audits[audit++] ?? [];
          writeFileSync(join(ctx.dir, "audit.json"), JSON.stringify(findings.length ? { verdict: "changes_requested", findings } : { verdict: "pass", findings: [] }));
        }
        return r;
      },
    };
    const go = () => advance(t.f, ref, { runner, maxSteps: 30 });
    expect(await go()).toMatchObject({ stage: "audit", status: "manual" });
    return { ref, go };
  }
  /** `first` stops Audit's first run and its F1 is sent to Build, which changes nothing for it; Audit's second run raises `second`. */
  async function ruledTwice(first: object[], second: object[], later: object[][] = [], builds: (string | null)[] = [null]) {
    const { ref, go } = await rounds([first, second, ...later], [REASON, ...builds]);
    acceptFindings(t.f, ref, { comment: FIRST, fix: ["F1"], by: "sam" });
    expect(await go()).toMatchObject({ stage: "audit", status: "manual" });
    return { ref, go };
  }
  const FIRST = "Take the write tool away: it must never write to the CRM";

  test("a ruling Build changed nothing for stays at Gate B when the next Audit gives its number to another finding", async () => {
    const { ref } = await ruledTwice([AGENT], [SENDER]);
    const play = acceptFindings(t.f, ref, { comment: "The sender is Dana", by: "sam" });
    expect(play.fixed).toMatchObject([{ finding: "F1", said: FIRST, kept: { by: "build", reason: REASON } }]);
    expect(play.accepted).toMatchObject([{ finding: "F1", said: "The sender is Dana" }]);
    const text = shown(ref);
    expect(text).toContain(FIRST);
    expect(text).toContain("The draft wasn't changed for it");
    expect(text).toContain(REASON);
    expect(text).toContain("The sender is Dana");
  }, 120_000);

  test("the same finding raised and ruled on again is listed once, with the newer ruling", async () => {
    const { ref } = await ruledTwice([AGENT], [SENDER, AGENT]);
    const play = acceptFindings(t.f, ref, { comment: "The sender is Dana, and I checked that the agent only reads", by: "sam" });
    expect(play.fixed).toBeUndefined();
    expect(play.accepted?.map((x) => x.finding)).toEqual(["F1", "F2"]);
    expect(shown(ref)).not.toContain(FIRST);
  }, 120_000);

  test("a ruling Build changed nothing for stays at Gate B when a later ruling changes the draft", async () => {
    // Audit's second run raises nothing new: only the finding the first --fix left unruled is still open.
    const { ref, go } = await ruledTwice([AGENT, SENDER], []);
    const before = snapshotOf(t.f, ref)!.snapshotId;
    acceptFindings(t.f, ref, { comment: "Put Dana in as the sender", fix: "all", by: "sam" });
    const play = await go();
    expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(snapshotOf(t.f, ref)!.snapshotId).not.toBe(before);
    const text = shown(ref);
    expect(text).toContain(FIRST);
    expect(text).toContain(REASON);
    expect(text).toContain("Put Dana in as the sender");
  }, 120_000);

  test("it stays there too when a plain accept of a new finding ends the round that changed the draft", async () => {
    const SUBJECT = { area: "style", severity: "needs_human", finding: "the subject line is long", fix: "shorten it" };
    const { ref, go } = await ruledTwice([AGENT, SENDER], [], [[SUBJECT]]);
    acceptFindings(t.f, ref, { comment: "Put Dana in as the sender", fix: "all", by: "sam" });
    expect(await go()).toMatchObject({ stage: "audit", status: "manual" });
    expect(acceptFindings(t.f, ref, { comment: "The subject line is fine as written", by: "sam" })).toMatchObject({ stage: "gate_b" });
    const text = shown(ref);
    expect(text).toContain(FIRST);
    expect(text).toContain(REASON);
    expect(text).toContain("The subject line is fine as written");
  }, 120_000);

  test("two findings that differ only by an address gw hides keep a ruling each", async () => {
    const who = (address: string) => ({ area: "safety", severity: "needs_human", finding: `the task goes to ${address}, and nobody has said who that is` });
    const { ref } = await ruledTwice([who("dana@northwind.com"), who("lee@globex.com")], []);
    const play = acceptFindings(t.f, ref, { comment: "The second one is right as it is", by: "sam" });
    expect(play.fixed).toMatchObject([{ said: FIRST, kept: { by: "build", reason: REASON } }]);
    // Without this the test would pass on words that differ.
    expect(play.accepted![0]!.findingText).toBe(play.fixed![0]!.findingText!);
    const text = shown(ref);
    expect(text).toContain(FIRST);
    expect(text).toContain("The second one is right as it is");
  }, 120_000);

  test("it is still there after Gate B is reopened: the plan is the same, and nothing was changed for it", async () => {
    const { ref, go } = await ruled([AGENT], REASON);
    expect(await go()).toMatchObject({ stage: "gate_b", status: "gate" });
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The sample client has no holdout data", ackNoStandards: true });
    reopenGate(t.f, ref, { gate: "B", comment: "Use the values I supplied" });
    expect(await advance(t.f, ref, { runner: scripted, maxSteps: 30 })).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(shown(ref)).toContain("I checked the agent in Clay: it only reads");
    expect(shown(ref)).toContain(REASON);
    // Another plan is other work.
    savePlay(t.f, { ...loadPlay(t.f, ref), status: "stopped" });
    reopenGate(t.f, ref, { gate: "A", comment: "Plan again" });
    expect(loadPlay(t.f, ref).fixed).toBeUndefined();
  }, 120_000);

  test("a Build that only adds test rows fixed nothing, and Gate B doesn't call it fixed", async () => {
    t = tempFactory();
    const ref = await toGateA();
    let audits = 0;
    const runner: Runner = {
      name: "scripted+",
      runStage: async (ctx: StageContext) => {
        if (ctx.stage === "build" && audits) {
          rewriteOutputs(ctx.dir, ["build.json", "build.md"]);
          const file = join(ctx.dir, "build.json");
          const build = JSON.parse(readFileSync(file, "utf8"));
          const added = clayx(["workflows", "test-data", "add", build.workflowId, "--rows", '[{"inputs":{"org_name":"Northwind","domain":"northwind.example"}}]'], { factory: t.f, client: loadClient(t.f, "acme"), play: ref, stage: "build", mode: "twin" });
          if (added.exitCode) throw new Error(added.stderr);
          writeFileSync(file, JSON.stringify({ ...build, retestOnly: REASON }));
          return { ok: true };
        }
        const r = await scripted.runStage(ctx);
        if (ctx.stage === "audit") writeFileSync(join(ctx.dir, "audit.json"), JSON.stringify(audits++ ? { verdict: "pass", findings: [] } : { verdict: "changes_requested", findings: [AGENT] }));
        return r;
      },
    };
    expect(await advance(t.f, ref, { runner, maxSteps: 30 })).toMatchObject({ stage: "audit", status: "manual" });
    const since = acceptFindings(t.f, ref, { comment: FIRST, fix: "all", by: "sam" }).gateFeedback!.at;
    const play = await advance(t.f, ref, { runner, maxSteps: 30 });
    expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
    // Build did write to Clay: rows, and nothing in the draft.
    expect(readLedger(t.f, "acme").calls.some((e) => e.ts >= since && e.stage === "build" && e.changedRows)).toBe(true);
    expect(play.fixed).toMatchObject([{ said: FIRST, kept: { by: "build", reason: REASON } }]);
    expect(play.statusMessage).not.toContain("fixed on a person's ruling");
    expect(shown(ref)).toContain(REASON);
  }, 120_000);

  test("each ruling keeps Build's own reason for it", async () => {
    const { ref, go } = await ruledTwice([AGENT, SENDER], [SENDER], [], ["Dana is already the sender."]);
    acceptFindings(t.f, ref, { comment: "Put Dana in as the sender", fix: "all", by: "sam" });
    expect(await go()).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(loadPlay(t.f, ref).fixed?.map((x) => [x.said, x.kept?.reason])).toEqual([[FIRST, REASON], ["Put Dana in as the sender", "Dana is already the sender."]]);
  }, 120_000);

  test("a list with something Build has to fix still needs a change, whatever Build or a person says", async () => {
    const { ref, go } = await ruled([BLOCKER, AGENT], REASON);
    expect(read(ref, feedback(ref, "audit-").at(-1)!)).toContain("Fix every item in the draft workflow");
    const play = await go();
    expect(play).toMatchObject({ stage: "build", status: "manual" });
    expect(play.attempts.at(-1)!.errors).toEqual([expect.stringContaining("No Clay changes since the last rejection")]);
    expect(play.attempts.at(-1)!.errors[0]).not.toContain("retestOnly");
    expect(nextStep(t.f, play).command).toBe("gw retry acme/lookalikes-01");
    expect(() => resetForRetry(t.f, ref, "verify")).toThrow("--from must be build or an earlier stage");
  }, 120_000);

  test("a draft somebody changed in Clay since isn't the one Audit read, so it can't be kept", async () => {
    const { ref, go } = await ruled([AGENT], REASON);
    const wf = snapshotOf(t.f, ref)!.workflowId;
    editTwin(t.f, (s) => { Object.assign(s.workflows[wf]!.nodes.find((n) => n.nodeType === "code" && !n.name.includes("suppress"))!, { description: "Changed by hand" }); });
    const play = await go();
    expect(play).toMatchObject({ stage: "build", status: "manual" });
    expect(play.attempts.at(-1)!.errors.join()).toContain("The draft isn't the one Build last recorded, though: ");
    expect(nextStep(t.f, play).command).toBe("gw retry acme/lookalikes-01 --from build");
    expect(() => resetForRetry(t.f, ref, "verify")).toThrow("The draft can't be kept as it is: it was changed in Clay after Build recorded it");
    // The command it printed is one gw takes.
    expect(resetForRetry(t.f, ref, "build")).toMatchObject({ stage: "build", status: "ready" });
  }, 120_000);
});

test("stage agents may never run gw accept", () => {
  expect(STAGE_DISALLOWED_TOOLS).toContain("Bash(gw accept *)");
});
