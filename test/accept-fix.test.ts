import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acceptFindings, advance } from "../src/core/engine.ts";
import { approvalPath } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { STAGE_DISALLOWED_TOOLS } from "../src/runner/headless.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, decideShown, type TempFactory, tempFactory } from "./helpers.ts";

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

test("stage agents may never run gw accept", () => {
  expect(STAGE_DISALLOWED_TOOLS).toContain("Bash(gw accept *)");
});
