/**
 * What a gate tells the person before a yes counts (ORCHID-766): each client decision made after the play was planned,
 * on every screen, and at Gate B each audience of the plan that holds another number than it did at Gate A. What the
 * signed approval says they were shown is what was printed.
 */
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killedAt } from "./kill.ts";
import { showJson } from "../src/cli/views.ts";
import { RECORDS } from "../src/clay/twin-records.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { decidedSincePlan, sincePlanLines } from "../src/core/decided.ts";
import { decide } from "../src/core/decisions.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { approvalPath, decideGate, type GateDecision, gateReview, loadApproval, reviewGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { countAtGateB } from "../src/core/pick-up.ts";
import { gateInShort, gateReviewLines } from "../src/core/review.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { detailLines } from "../src/tui/model.ts";
import { factoryAtGateA, fakeClayBin, tempFactory } from "./helpers.ts";

const runner = new ScriptedRunner("lookalikes");
const ref: PlayRef = { client: "acme", id: "p-01" };
const A: GateDecision = { gate: "A", decision: "approved" };
const B: GateDecision = { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true };
const made: string[] = [];
let waits: ReturnType<typeof spyOn>;
beforeAll(() => void (waits = spyOn(Bun, "sleepSync").mockImplementation(() => {})));
afterAll(() => waits.mockRestore());
afterAll(() => made.forEach((root) => rmSync(root, { recursive: true, force: true })));

function copy(from: string): Factory {
  const root = mkdtempSync(join(tmpdir(), "gw-tells-"));
  made.push(root);
  cpSync(from, root, { recursive: true });
  return loadFactory(root);
}

/** The play at each gate, before anybody opened its review. */
const points = (async () => {
  const { f } = await factoryAtGateA();
  made.push(f.root);
  const gateA = copy(f.root).root;
  gateReview(f, ref, "A");
  decideGate(f, ref, A);
  expect((await advance(f, ref, { runner })).status).toBe("gate");
  return { A: gateA, B: f.root };
})();

/** `count` more records in the plan's source audience while `step` runs. */
async function grown<T>(count: number, step: () => T | Promise<T>): Promise<T> {
  const was = RECORDS.companies.length;
  for (let n = 0; n < count; n++) RECORDS.companies.push({ ...RECORDS.companies[0]!, id: 100_000 + n });
  try {
    return await step();
  } finally {
    RECORDS.companies.length = was;
  }
}

const LEGAL = { key: "contacts.do_not_contact", value: "northwind.example", by: "sam" };
const refusal = (step: () => unknown): string => {
  try {
    step();
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("it wasn't refused");
};
const back = (gate: "A" | "B") => `gw reject acme/p-01 --gate ${gate}${gate === "B" ? " --to plan" : ""} --comment "Follow the client's decision contacts.do_not_contact"`;
/** That a screen names the decision, that it isn't in the play, and how to get it in. */
function told(gate: "A" | "B", screen: string, where: string): void {
  const flat = screen.replace(/\s+/g, " ");
  for (const says of ['NOT IN THIS PLAY: the client\'s decision contacts.do_not_contact: "northwind.example", made after the plan', back(gate)]) expect([where, flat]).toEqual([where, expect.stringContaining(says)]);
}
/** `gw show`, as a person runs it in another window. */
function gwShow(f: Factory, ...args: string[]): string {
  const env = { ...process.env, GW_HOME: f.root, GREENWARE_STATE_DIR: join(f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1" };
  return Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), "show", "acme/p-01", ...args], { cwd: f.root, env }).stdout.toString();
}

for (const gate of ["A", "B"] as const) {
  const yes = gate === "A" ? A : B;
  const on = gate === "A" ? "build" : "publish";

  test(`Gate ${gate}: a decision made before the review is first opened is in gw show and its JSON, whose hash approves the play`, async () => {
    const f = copy((await points)[gate]);
    decide(f, "acme", LEGAL);
    told(gate, gwShow(f), "gw show");
    const { gate: json } = JSON.parse(gwShow(f, "--json"));
    told(gate, json.summary.join("\n"), "gw show --json");
    expect(json.decidedSincePlan).toEqual({ decisions: [{ key: LEGAL.key, value: LEGAL.value }], reject: back(gate) });
    decideGate(f, ref, { ...yes, expectedArtifactHash: json.hash });
    expect(loadPlay(f, ref).stage).toBe(on);
    if (gate === "B") expect((await advance(f, ref, { runner })).status).toBe("done");
  }, 60_000);

  test(`Gate ${gate}: when a yes is refused in one window, the review another window opens names the decision`, async () => {
    const f = copy((await points)[gate]);
    const { hash } = reviewGate(f, ref, gate);
    decide(f, "acme", LEGAL);
    const said = refusal(() => decideGate(f, ref, { ...yes, expectedArtifactHash: hash }));
    expect(said).toStartWith(`Gate ${gate} changed since you reviewed it. The client's decisions changed: contacts.do_not_contact is new: "northwind.example".`);
    // Gate A's two hashes stand after everything that says what changed, and how to go on.
    if (gate === "A") expect(said.indexOf(hash)).toBeGreaterThan(said.indexOf("Review it again with gw show"));
    told(gate, gwShow(f), "window 2");
    decideGate(f, ref, { ...yes, expectedArtifactHash: reviewGate(f, ref, gate).hash });
    expect(loadPlay(f, ref).stage).toBe(on);
  }, 60_000);

  test(`Gate ${gate}: a yes without a hash counts once another window or the board has shown the decision, and they name it`, async () => {
    const f = copy((await points)[gate]);
    reviewGate(f, ref, gate);
    decide(f, "acme", LEGAL);
    const g = copy(f.root);
    // The board draws the play: its Now tab, its Review tab, and the short lines beside a prompt.
    told(gate, detailLines(g, loadPlay(g, ref), "Review").map((l) => l.text).join("\n"), "the Review tab");
    told(gate, detailLines(g, loadPlay(g, ref), "Now").map((l) => l.text).join("\n"), "the Now tab");
    expect(gateInShort(g, loadPlay(g, ref), gate).warnings).toContain("not in this play: the client's decision contacts.do_not_contact, made after the plan");
    if (gate === "A") decideGate(g, ref, yes);
    // At Gate B a pane opens no review, so a yes is still about the one before the decision.
    else expect(refusal(() => decideGate(g, ref, yes))).toContain("contacts.do_not_contact is new");
    told(gate, gwShow(f), "another window");
    decideGate(f, ref, yes);
    expect(loadPlay(f, ref).stage).toBe(on);
  }, 60_000);

  test(`Gate ${gate}: killed after the new review is saved and before it prints, the next review names the decision`, async () => {
    const f = copy((await points)[gate]);
    const { hash } = reviewGate(f, ref, gate);
    decide(f, "acme", LEGAL);
    await killedAt(f, ref, `gate-preview/${gate}.json`, () => {
      reviewGate(f, ref, gate);
      // What a dead process would have printed: the next write is never reached.
      savePlay(f, loadPlay(f, ref));
    });
    expect(loadPlay(f, ref)).toMatchObject({ stage: gate === "A" ? "gate_a" : "gate_b", status: "gate" });
    expect(refusal(() => decideGate(copy(f.root), ref, { ...yes, expectedArtifactHash: hash }))).toContain("contacts.do_not_contact is new");
    told(gate, gwShow(f), "the next review");
  }, 60_000);
}

test("Gate A: a yes typed without ever opening the review names the decision, whether it is taken or refused", async () => {
  const f = copy((await points).A);
  decide(f, "acme", LEGAL);
  const taken = copy(f.root);
  const said: string[] = [];
  decideGate(taken, ref, { ...A, report: (line) => said.push(line) });
  expect(loadPlay(taken, ref).stage).toBe("build");
  expect(said).toContain('NOT IN THIS PLAY: the client\'s decision contacts.do_not_contact: "northwind.example", made after the plan');
  expect(said.at(-1)).toContain(`gw reopen acme/p-01 --gate A --comment "Follow the client's decision contacts.do_not_contact"`);
  // Refused for something else, its command has the hash of a review nobody has seen but in this refusal.
  rmSync(join(f.root, "clients", "acme", "gold", "closed_won.csv"));
  const no = refusal(() => decideGate(f, ref, A));
  expect(no).toMatch(/--expect [0-9a-f]{64}/);
  told("A", no, "the refusal");
});

test("only what the plan was made without is named: a changed decision with what it said, and none set back to that", async () => {
  const f = copy((await points).A);
  const log = join(f.root, "clients", "acme", "decisions.jsonl");
  for (const [key, value] of [["icp.employees", "200-2000"], ["routing.reps", "Dana Whitfield"]]) appendFileSync(log, `${JSON.stringify({ key, value, by: "sam", at: "2020-01-01T00:00:00.000Z" })}\n`);
  const lines = () => gateReviewLines(f, loadPlay(f, ref), "A").map((l) => l.text).filter((l) => l.startsWith("NOT IN THIS PLAY"));
  expect(lines()).toEqual([]);
  decide(f, "acme", { key: "icp.employees", value: "50-500", by: "sam" });
  decide(f, "acme", { key: "fields.icp_score", value: "none", note: "they don't score accounts", by: "sam" });
  decide(f, "acme", { key: "verify.holdouts", value: "none: no closed-won history yet", by: "sam" });
  expect(lines()).toEqual([
    `NOT IN THIS PLAY: the client's decision icp.employees: "50-500", made after the plan, which went by "200-2000"`,
    `NOT IN THIS PLAY: the client's decision fields.icp_score: "none (they don't score accounts)", made after the plan`,
  ]);
  decide(f, "acme", { key: "icp.employees", value: "200-2000", by: "sam" });
  expect(lines()).toHaveLength(1);
});

test("a decision recorded again in the same words is no new one, a field mapping included", async () => {
  const { f, cleanup } = await factoryAtGateA();
  try {
    const mapping = { key: "fields.icp_score", value: "none", note: "they don't score accounts", by: "sam" };
    const play = loadPlay(f, ref);
    decide(f, "acme", LEGAL);
    decide(f, "acme", mapping);
    // Both were made before the plan was written.
    const plan = new Date(Date.now() + 5).toISOString();
    savePlay(f, { ...play, attempts: play.attempts.map((a) => (a.stage === "plan" ? { ...a, startedAt: plan } : a)) });
    await Bun.sleep(10);
    for (const again of [LEGAL, mapping]) decide(f, "acme", { ...again, by: "kim" });
    expect(decidedSincePlan(f, loadPlay(f, ref), "A").decisions).toEqual([]);
    decide(f, "acme", { ...mapping, note: "they stopped scoring" });
    decide(f, "acme", { ...LEGAL, value: "globex.example" });
    expect(decidedSincePlan(f, loadPlay(f, ref), "A").decisions.map((d) => d.key)).toEqual([LEGAL.key, mapping.key]);
  } finally {
    cleanup();
  }
});

for (const [what, answer] of [["its login expired", `"whoami ") echo '{"error":{"code":"auth_required","message":"login expired"}}' >&2; exit 3;;`], ["it gave no answer", `"audiences records") echo '{"error":{"code":"network_error","message":"connection reset"}}' >&2; exit 5;;`]] as const) {
  test(`a decision made while Clay was away for a finished spec's checks (${what}) is named, however often they ran again`, async () => {
    const saved = { bin: process.env.GW_CLAY_BIN, scenario: process.env.GW_SCENARIO };
    process.env.GW_SCENARIO = "segment";
    const { f, cleanup } = tempFactory();
    try {
      const segment = createPlay(f, "acme", "Save a segment of existing companies", { id: "segment-01" });
      const scripted = new ScriptedRunner("segment");
      const away = () => {
        process.env.GW_CLAY_BIN = fakeClayBin(f.root, answer);
        f.config.clay = "live";
      };
      let specs = 0;
      const agent: Runner = {
        name: "scripted",
        async runStage(ctx) {
          const r = await scripted.runStage(ctx);
          if (ctx.stage === "spec" && ++specs === 1) away();
          return r;
        },
      };
      const again = () => (loadPlay(f, segment).status === "blocked" ? resetForRetry(f, segment) : null, advance(f, segment, { runner: agent }));
      expect((await again()).stage).toBe("spec");
      decide(f, "acme", LEGAL);
      // Clay is still away the next time, and back the time after.
      expect((await again()).stage).toBe("spec");
      f.config.clay = "twin";
      delete process.env.GW_CLAY_BIN;
      const play = await again();
      expect([play.stage, play.status, specs]).toEqual(["gate_a", "gate", 1]);
      expect(gateReviewLines(f, play, "A").map((l) => l.text).join("\n")).toContain('NOT IN THIS PLAY: the client\'s decision contacts.do_not_contact: "northwind.example"');
    } finally {
      for (const [name, value] of [["GW_CLAY_BIN", saved.bin], ["GW_SCENARIO", saved.scenario]] as const) if (value === undefined) delete process.env[name]; else process.env[name] = value;
      cleanup();
    }
  }, 60_000);
}

test("an interrupted approval names a new decision once, by its key", async () => {
  for (const gate of ["A", "B"] as const) {
    const f = copy((await points)[gate]);
    gateReview(f, ref, gate);
    await killedAt(f, ref, `approvals/${gate}.json`, () => decideGate(f, ref, gate === "A" ? A : B));
    decide(f, "acme", LEGAL);
    const { statusMessage } = await advance(f, ref, { runner, maxSteps: 0 });
    expect(statusMessage).toContain("Changed: the client decision contacts.do_not_contact.");
  }
}, 60_000);

const MOVED = "source audience audseg_closedwon45d: 5,003 records now, 3 at Gate A (plan expected ~40 seeds)";
const RECORD = "records in source audience audseg_closedwon45d";

test("Gate B shows an audience that grew since Gate A with both numbers, and an approval cut short there goes on", async () => {
  const f = copy((await points).A);
  gateReview(f, ref, "A");
  decideGate(f, ref, A);
  await grown(5000, async () => {
    const waiting = await advance(f, ref, { runner });
    expect([waiting.stage, waiting.status]).toEqual(["gate_b", "gate"]);
    const screen = gwShow(f).replace(/\s+/g, " ");
    expect(screen).toContain(MOVED);
    expect(detailLines(f, waiting, "Review").map((l) => l.text).join("\n")).toContain(MOVED);
    expect(gateInShort(f, waiting, "B").warnings).toContain(MOVED);
    decide(f, "acme", LEGAL);
    // What another screen prints, whole: the decision, how to get it in, then the audience.
    expect(sincePlanLines(f, waiting, "B").map((l) => [l.tone, l.text.slice(0, 16)])).toEqual([["bad", "NOT IN THIS PLAY"], ["warn", "  Approving goes"], ["warn", "Counted again: s"]]);
    expect(gateReviewLines(f, waiting, "B").slice(0, 3)).toEqual(sincePlanLines(f, waiting, "B"));
    expect(showJson(f, waiting).gate!.audiences).toEqual([{ role: "source", name: "audseg_closedwon45d", expected: "~40 seeds", now: "5,003 records", atGateA: "3 records", moved: true }]);
    // Uninterrupted, and killed before it was applied.
    const on = copy(f.root);
    decideGate(on, ref, B);
    expect((await advance(on, ref, { runner })).status).toBe("done");
    await killedAt(f, ref, "approvals/B.json", () => decideGate(f, ref, B));
    expect(loadApproval(f, ref, "B")!.shown![RECORD]).toBe("5,003 records");
    expect((await advance(f, ref, { runner })).status).toBe("done");
  });
}, 120_000);

test("an approval keeps the numbers of the review the person read, and at Gate B another number needs another yes", async () => {
  const f = copy((await points).A);
  gateReview(f, ref, "A");
  await grown(5000, async () => {
    // Clay holds 5,003 by the time they say yes to the 3 they read.
    decideGate(f, ref, A);
    expect(loadApproval(f, ref, "A")!.shown![RECORD]).toBe("3 records");
    await advance(f, ref, { runner });
    expect(gateReviewLines(f, loadPlay(f, ref), "B").map((l) => l.text).join("\n")).toContain(MOVED);
  });
  const { hash } = reviewGate(f, ref, "B");
  await grown(10, () => countAtGateB(f, loadPlay(f, ref)));
  for (const expectedArtifactHash of [hash, undefined]) {
    const g = copy(f.root);
    const said = refusal(() => decideGate(g, ref, { ...B, expectedArtifactHash }));
    expect(said).toStartWith(`Gate B changed since you reviewed it. The plan's audiences hold another number of records: ${RECORD}: 5,003 records → 13 records.`);
    expect(said).toContain("source audience audseg_closedwon45d: 13 records now, 3 at Gate A");
    decideGate(g, ref, { ...B, expectedArtifactHash: /--expect ([0-9a-f]{64})/.exec(said)![1] });
    expect(loadApproval(g, ref, "B")!.shown![RECORD]).toBe("13 records");
  }
}, 120_000);

test("Gate B says when an audience holds what it did, and when the approval of the plan doesn't say what that was", async () => {
  const f = copy((await points).B);
  const lines = () => gateReviewLines(f, loadPlay(f, ref), "B").map((l) => l.text).filter((l) => l.startsWith("Counted again"));
  expect(lines()).toEqual(["Counted again, and as at Gate A: source audience audseg_closedwon45d: 3 records (plan expected ~40 seeds)"]);
  // As v0.20.1 recorded it.
  const { shown: _, mac: __, ...a } = loadApproval(f, ref, "A")! as Record<string, unknown>;
  writeSignedRecord(f, approvalPath(f, ref, "A"), "approval", a);
  expect(lines()).toEqual(["Counted again: source audience audseg_closedwon45d: 3 records now, and the approval of the plan doesn't say how many at Gate A (plan expected ~40 seeds)"]);
});
