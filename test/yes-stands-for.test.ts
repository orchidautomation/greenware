/**
 * What a yes at a gate stands for (ORCHID-766): the client's decisions as they were in the review the person read, and
 * the numbers. One made since is named, with what makes it count. An approval that a kill cut short is finished, or the
 * person is told why not in one line, also when Clay is lost partway.
 */
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sentToClay } from "./kill.ts";
import { classify } from "../src/clay/classes.ts";
import { clearFaults, injectFault } from "../src/clay/twin-faults.ts";
import { RECORDS } from "../src/clay/twin-records.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { decide } from "../src/core/decisions.ts";
import { advance } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { gateHash, gateReview, isGateApproved, reviewGate } from "../src/core/gates.ts";
import { loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideConfirmed as decideGate, decideShown, factoryAtGateA } from "./helpers.ts";

const runner = new ScriptedRunner("lookalikes");
const ref: PlayRef = { client: "acme", id: "p-01" };
const A = { gate: "A", decision: "approved" } as const;
const B = { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true } as const;
const made: string[] = [];
// Gate B's reading of the draft waits before it asks a Clay that gave no answer again.
let waits: ReturnType<typeof spyOn>;
beforeAll(() => void (waits = spyOn(Bun, "sleepSync").mockImplementation(() => {})));
afterAll(() => waits.mockRestore());
afterAll(() => made.forEach((root) => rmSync(root, { recursive: true, force: true })));

function copy(from: string): Factory {
  const root = mkdtempSync(join(tmpdir(), "gw-yes-"));
  made.push(root);
  cpSync(from, root, { recursive: true });
  return loadFactory(root);
}

/** The play at each gate, its review read once. */
const points = (async () => {
  const { f } = await factoryAtGateA();
  made.push(f.root);
  gateReview(f, ref, "A");
  const gateA = copy(f.root).root;
  decideShown(f, ref, A);
  expect((await advance(f, ref, { runner })).status).toBe("gate");
  gateReview(f, ref, "B");
  return { gateA, gateB: f.root };
})();

/** The play as a gw killed between recording an approval and moving the play leaves it. */
async function recorded(gate: "A" | "B"): Promise<Factory> {
  const f = copy((await points)[gate === "A" ? "gateA" : "gateB"]);
  const before = loadPlay(f, ref);
  decideShown(f, ref, gate === "A" ? A : B);
  savePlay(f, before);
  return f;
}

const LEGAL = { key: "contacts.do_not_contact", value: "northwind.example", by: "sam" };
for (const gate of ["A", "B"] as const) {
  const yes = gate === "A" ? A : B;
  const back = `gw reject acme/p-01 --gate ${gate} --to spec --comment "Follow the client's decision contacts.do_not_contact"`;
  test(`a client decision made after Gate ${gate} was shown is named to a yes to that review, once, with what makes it count`, async () => {
    const f = copy((await points)[gate === "A" ? "gateA" : "gateB"]);
    const { hash } = reviewGate(f, ref, gate);
    const same = copy(f.root);
    decide(f, "acme", LEGAL);
    // With the hash of the review they read, and without one.
    for (const [g, expect_] of [[f, hash], [copy(f.root), undefined]] as const) {
      let said = "";
      try {
        decideGate(g, ref, { ...yes, expectedArtifactHash: expect_ });
      } catch (e) {
        said = (e as Error).message;
      }
      expect(said).toContain('The client\'s decisions changed: contacts.do_not_contact is new: "northwind.example".');
      expect(said).toContain(`This play was ${gate === "A" ? "planned" : "built"} without that decision, and approving again does not put it in the play. Only going back to Spec + Contract does: ${back}`);
      expect(said.toLowerCase()).toContain("nothing was approved");
      expect([loadPlay(g, ref).status, isGateApproved(g, ref, gate)]).toEqual(["gate", false]);
      const now = /--expect ([0-9a-f]{64})/.exec(said)?.[1];
      expect(now).toBe(reviewGate(g, ref, gate).hash);
      expect(now).not.toBe(hash);
      // The person has seen it now, so their next yes is taken.
      decideGate(g, ref, { ...yes, expectedArtifactHash: expect_ && now });
      expect(loadPlay(g, ref).stage).toBe(gate === "A" ? "build" : "publish");
    }
    // Going back is the other way out, as it is printed.
    decideGate(same, ref, { gate, decision: "rejected", comment: "Follow the client's decision contacts.do_not_contact", to: "spec" });
    expect(loadPlay(same, ref).stage).toBe("spec");
  });

  test(`Gate ${gate} takes one visit while no decision changed, and a later one doesn't end an approval that was applied`, async () => {
    const f = copy((await points)[gate === "A" ? "gateA" : "gateB"]);
    decide(f, "acme", LEGAL);
    decideGate(f, ref, { ...yes, expectedArtifactHash: reviewGate(f, ref, gate).hash });
    expect(loadPlay(f, ref).stage).toBe(gate === "A" ? "build" : "publish");
    decide(f, "acme", { ...LEGAL, value: "northwind.example, globex.example" });
    expect(isGateApproved(f, ref, gate)).toBe(true);
  });
}

test("a refusal shows where a long decision changed, and offers no way back for a decision the gate itself goes by", async () => {
  const f = copy((await points).gateB);
  const names = Array.from({ length: 40 }, (_, i) => `company-${i}.example`);
  decide(f, "acme", { ...LEGAL, value: names.join(", ") });
  let { hash } = reviewGate(f, ref, "B");
  decide(f, "acme", { ...LEGAL, value: [...names.slice(0, 38), "globex.example", ...names.slice(38)].join(", ") });
  expect(() => decideGate(f, ref, { ...B, expectedArtifactHash: hash })).toThrow(/contacts\.do_not_contact said "….*company-39\.example" and says "….*globex\.example.*" now/);
  hash = reviewGate(f, ref, "B").hash;
  decide(f, "acme", { key: "verify.holdouts", value: "none: no closed-won history yet", by: "sam" });
  let said = "";
  try {
    decideGate(f, ref, { ...B, expectedArtifactHash: hash });
  } catch (e) {
    said = (e as Error).message;
  }
  expect(said).toContain('verify.holdouts is new: "none: no closed-won history yet"');
  expect(said.split("\n")[0]).not.toContain("going back");
});

test("each refusal of an interrupted approval keeps only the gate's own line of the message before it", async () => {
  for (const gate of ["A", "B"] as const) {
    const f = copy((await points)[gate === "A" ? "gateA" : "gateB"]);
    const own = loadPlay(f, ref).statusMessage!;
    const lengths: number[] = [];
    for (const value of ["1-10", "2-10", "3-10", "4-10"]) {
      gateReview(f, ref, gate);
      const waiting = loadPlay(f, ref);
      decideShown(f, ref, gate === "A" ? A : B);
      savePlay(f, waiting);
      decide(f, "acme", { key: "icp.employees", value, by: "sam" });
      const { statusMessage } = await advance(f, ref, { runner, maxSteps: 0 });
      expect(statusMessage).toEndWith(` · It waits at the gate again · ${own}`);
      lengths.push(statusMessage!.length);
    }
    expect(new Set(lengths).size).toBe(1);
  }
}, 60_000);

const LOST = { kind: "error", exitCode: 5, code: "network_error", message: "connection reset", times: 100 } as const;

test("Clay lost partway through finishing an approval: at Gate A it stands and waits, at Gate B the person is told Clay is unavailable", async () => {
  // Every read the finishing makes, in order: Clay is lost from each of them on.
  for (const gate of ["A", "B"] as const) {
    const base = await recorded(gate);
    const reads = copy(base.root);
    const from = sentToClay.length;
    await advance(reads, ref, { runner, maxSteps: 0 });
    const sent = sentToClay.slice(from);
    expect(loadPlay(reads, ref).stage).toBe(gate === "A" ? "build" : "publish");
    expect(sent.length).toBeGreaterThan(3);
    for (let n = 0; n < sent.length; n++) {
      const f = copy(base.root);
      const commands = [...new Set(sent.slice(n).map((x) => classify(x.split(" ")).path.join(" ")))];
      for (const command of commands) injectFault(f.root, { ...LOST, command, skip: sent.slice(0, n).filter((x) => classify(x.split(" ")).path.join(" ") === command).length });
      const play = await advance(f, ref, { runner, maxSteps: 0 });
      const where = `lost at read ${n} of ${sent.length}, ${sent[n]!.slice(0, 80)}: ${play.stage} ${play.status}`;
      // The last reads may be ones an approval goes on without.
      if (play.status !== "gate") continue;
      expect([where, play.statusMessage]).toEqual([where, expect.stringContaining(gate === "A" ? "Clay was unavailable while applying your approval" : "Clay is unavailable, so")]);
      expect([where, play.statusMessage]).toEqual([where, expect.not.stringMatching(/not counted|no longer matches|Reject to Build/)]);
      expect([where, isGateApproved(f, ref, gate)]).toEqual([where, gate === "A"]);
      clearFaults(f.root);
      if (gate === "A") expect([where, (await advance(f, ref, { runner, maxSteps: 0 })).stage]).toEqual([where, "build"]);
      rmSync(f.root, { recursive: true, force: true });
    }
  }
}, 120_000);

test("an ordinary approval at Gate B says Clay is unavailable when the draft can't be read, and never to reject to Build", async () => {
  const f = copy((await points).gateB);
  // Whether somebody published the workflow is read first: without that answer nothing is approved either.
  injectFault(f.root, { ...LOST, command: "workflows get" });
  expect(() => decideGate(f, ref, B)).toThrow(/^Gate B: nothing was approved, because Clay didn't confirm whether somebody published the workflow already .* Approve again once Clay answers\.$/);
  clearFaults(f.root);
  for (const command of ["workflows graph get", "audiences get"]) injectFault(f.root, { ...LOST, command });
  expect(() => decideGate(f, ref, B)).toThrow(/^Clay is unavailable, so Gate B can't compare the draft with what Build recorded .* Nothing was approved\. Approve again once Clay answers\.$/);
  clearFaults(f.root);
  decideGate(f, ref, B);
  expect(loadPlay(f, ref).stage).toBe("publish");
}, 60_000);


test("the plan's audiences are counted again when Gate B is reached, so a kill there asks nothing about what moved since Gate A", async () => {
  const f = copy((await points).gateA);
  decideShown(f, ref, A);
  RECORDS.companies.push({ ...RECORDS.companies[0]!, id: 199 });
  try {
    const waiting = await advance(f, ref, { runner });
    expect([waiting.stage, waiting.status]).toEqual(["gate_b", "gate"]);
    decideShown(f, ref, B);
    savePlay(f, waiting);
    expect((await advance(f, ref, { runner, maxSteps: 0 })).stage).toBe("publish");
  } finally {
    RECORDS.companies.pop();
  }
}, 60_000);

test("a review an earlier gw showed is refused once when the client has decisions, and says why", async () => {
  const f = copy((await points).gateB);
  decide(f, "acme", LEGAL);
  reviewGate(f, ref, "B");
  const hash = "a".repeat(64);
  const file = join(playDir(f, ref), ".greenware", "gate-preview", "B.json");
  const { previews } = JSON.parse(readFileSync(file, "utf8")) as { previews: Record<string, unknown>[] };
  // As that gw kept it: no decisions, bound to the files alone, and so with another hash.
  const old = { ...previews[0]!, hash, decided: undefined, bound: gateHash(f, ref, "B") };
  writeSignedRecord(f, file, "gate-preview.json", { previews: [old] });
  expect(() => decideGate(f, ref, { ...B, expectedArtifactHash: hash })).toThrow("A yes covers the client's decisions too, and the gw that showed you this review didn't say so.");
  decideGate(f, ref, { ...B, expectedArtifactHash: reviewGate(f, ref, "B").hash });
  expect(loadPlay(f, ref).stage).toBe("publish");
});
