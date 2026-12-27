/**
 * A record gw keeps for a play that is cut short (a full disk, a bad merge) stops the play with a sentence that is true
 * and a command that works, and a damaged approval never counts as one (ORCHID-795).
 */
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadResources } from "../src/clay/resources.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { decideGate, isGateApproved, reopenGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay, setStatus } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { loadPrereqs, loadSetup } from "../src/core/setup.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

const ref: PlayRef = { client: "acme", id: "la-01" };
const runner = new ScriptedRunner("lookalikes");
let t: TempFactory;
const saved: Record<string, string> = {};
/** Keep the factory as it is now, to start tests from. */
const keep = (name: string) => cpSync(t.f.root, (saved[name] = mkdtempSync(join(tmpdir(), "gw-test-cut-"))), { recursive: true });
const from = (name: string) => {
  t = tempFactory({ gold: true });
  rmSync(t.f.root, { recursive: true, force: true });
  cpSync(saved[name]!, t.f.root, { recursive: true });
};
const at = (name: string) => join(playDir(t.f, ref), name);
/** Leave the first half of a file, as a write the disk stopped does. */
const cut = (path: string) => writeFileSync(path, readFileSync(path, "utf8").slice(0, Math.floor(readFileSync(path, "utf8").length / 2)));
const step = () => nextStep(t.f, loadPlay(t.f, ref));

beforeAll(async () => {
  t = tempFactory({ gold: true });
  createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: ref.id });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  keep("gateA");
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  keep("approved");
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  keep("gateB");
  t.cleanup();
});
afterEach(() => t?.cleanup());
afterAll(() => {
  for (const dir of Object.values(saved)) rmSync(dir, { recursive: true, force: true });
});

test("a cut-short setup.json before Build: Gate A stops counting, and approving it again finds what was made", async () => {
  from("approved");
  const made = loadResources(t.f, loadClient(t.f, "acme")).map((r) => r.id);
  const before = loadSetup(t.f, ref)!;
  cut(at("setup.json"));
  expect(loadSetup(t.f, ref)).toBeNull();
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  const play = await advance(t.f, ref, { runner, maxSteps: 1 });
  expect(play.status).toBe("blocked");
  expect(play.statusMessage).toStartWith("setup.json isn't valid JSON (cut short, or edited by hand?), so the engine ignores it and Gate A no longer counts. Restore it from git, then gw retry acme/la-01.");
  expect(step()).toMatchObject({ action: "approve_gate", needsHuman: true, command: 'gw reopen acme/la-01 --gate A --comment "approve again, setup.json was damaged"', alternatives: [{ command: "gw retry acme/la-01" }] });

  reopenGate(t.f, ref, { gate: "A", comment: "approve again, setup.json was damaged" });
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
  expect(loadSetup(t.f, ref)).toMatchObject({ audiences: before.audiences, fields: before.fields });
  expect(loadResources(t.f, loadClient(t.f, "acme")).map((r) => r.id)).toEqual(made);
});

for (const file of ["setup.json", "approvals/A.json"]) {
  test(`a cut-short ${file} at Gate B: the way on is a rejection to Plan, which the gate takes`, async () => {
    from("gateB");
    cut(at(file));
    expect(isGateApproved(t.f, ref, "A")).toBe(false);
    const next = step();
    expect(next).toMatchObject({ action: "reject_gate", needsHuman: true, command: 'gw reject acme/la-01 --gate B --to plan --comment "<what changed>"' });
    expect(() => reopenGate(t.f, ref, { gate: "A", comment: "again" })).toThrow("reopen is for blocked, manual or stopped plays");
    decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "plan", comment: "approve again" });
    expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_a", status: "gate" });
  });
}

test("a setup.json that is gone before Build: the user approves Gate A again, and a retry is not offered", async () => {
  from("approved");
  rmSync(at("setup.json"));
  expect(await advance(t.f, ref, { runner, maxSteps: 1 })).toMatchObject({ status: "blocked" });
  expect(step()).toMatchObject({ action: "approve_gate", needsHuman: true, command: 'gw reopen acme/la-01 --gate A --comment "<the user\'s ruling>"' });
});

test("a cut-short prereqs.json names the command its gate takes, and that writes it again", async () => {
  for (const [state, gate] of [["gateA", "A"], ["gateB", "B"]] as const) {
    from(state);
    cut(at("prereqs.json"));
    expect(() => loadPrereqs(playDir(t.f, ref))).toThrow(`Restore it from git, or have it written again: gw reject acme/la-01 --gate ${gate} --to plan --comment "write the damaged file again"`);
    decideGate(t.f, ref, { gate, decision: "rejected", to: "plan", comment: "write the damaged file again" });
    expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_a", status: "gate" });
    expect(loadPrereqs(playDir(t.f, ref))).not.toBeNull();
    t.cleanup();
  }
  from("approved");
  cut(at("prereqs.json"));
  expect(() => loadPrereqs(playDir(t.f, ref))).toThrow("have it written again: gw reopen acme/la-01 --gate A");
});

test("a cut-short approval before Build never counts: the user approves again, or restores the file", async () => {
  from("approved");
  cut(at("approvals/A.json"));
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  expect((await advance(t.f, ref, { runner, maxSteps: 1 })).status).toBe("blocked");
  expect(step()).toMatchObject({ action: "reopen", needsHuman: true, command: 'gw reopen acme/la-01 --gate A --comment "approve again, approvals/A.json was damaged"', alternatives: [{ command: "gw retry acme/la-01" }] });
});

test("a cut-short snapshot.json: the way on is Build, which records it again", async () => {
  from("gateB");
  cut(at("snapshot.json"));
  resetForRetry(t.f, savePlay(t.f, { ...loadPlay(t.f, ref), stage: "verify", status: "stopped" }));
  expect(await advance(t.f, ref, { runner, maxSteps: 1 })).toMatchObject({ stage: "verify", status: "blocked" });
  expect(step()).toMatchObject({ action: "retry", command: "gw retry acme/la-01 --from build" });
  resetForRetry(t.f, ref, "build");
  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
});

test("a cut-short resources.json is named, and never read as nothing made", () => {
  from("approved");
  const path = join(t.f.root, "clients", "acme", "resources.json");
  cut(path);
  expect(() => loadResources(t.f, loadClient(t.f, "acme"))).toThrow(/clients\/acme\/resources\.json is not valid JSON \(.*\)\. Restore it from git$/);
});

test("a stop on a test run Clay hasn't listed says how long is left, on the line that is shown first", () => {
  from("gateB");
  const refused = JSON.stringify({ error: { code: "budget_unverifiable", message: `an earlier test call ended without naming its runs, and Clay can take a while to list them; ${"x".repeat(400)}`, details: { allowedClasses: ["read"], retryAfterSeconds: 240 } } });
  const stop = (agoSeconds: number) => {
    const play = loadPlay(t.f, ref);
    const ended = new Date(Date.now() - agoSeconds * 1000).toISOString();
    const attempt = { ...play.attempts.at(-1)!, stage: "verify" as const, outcome: "blocked" as const, errors: [refused], startedAt: ended, endedAt: ended };
    return nextStep(t.f, setStatus(t.f, savePlay(t.f, { ...play, stage: "verify", attempts: [...play.attempts, attempt] }), "blocked", "Verify stopped"));
  };
  const next = stop(0);
  expect(next.command).toBe("gw retry acme/la-01");
  expect(next.reason).toMatch(/^wait (239|240) seconds \(until \d\d:\d\d.*\): what an earlier test run did isn't known yet/);
  expect(stop(300).reason).toStartWith("an earlier test run has had its time to show in Clay. Then retry");
});
