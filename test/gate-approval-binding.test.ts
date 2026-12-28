import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { decideGate, isGateApproved, openReview } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// ORCHID-427: gw approve --expect binds the approval to the gate the reviewer was shown.
setDefaultTimeout(30_000);

let t: TempFactory;
afterEach(() => t?.cleanup());
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");

function gw(...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { env: { ...process.env, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

async function gateA() {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "gates" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref).stage).toBe("gate_a");
  return ref;
}

test("gw show prints the gate hash; --expect refuses after an edit, naming both hashes and the file, and a plain approve still works", async () => {
  const ref = await gateA();
  const shown = gw("show", "acme/gates");
  const match = /gate A hash ([0-9a-f]{64})/.exec(shown.out);
  expect(match).not.toBeNull();
  const reviewed = match![1]!;
  expect(reviewed).toBe(openReview(t.f, ref, "A").hash);

  appendFileSync(join(playDir(t.f, ref), "plan.md"), "\nhand edit after the review\n");
  const now = openReview(t.f, ref, "A").hash;
  expect(now).not.toBe(reviewed);

  const refused = gw("approve", "acme/gates", "--gate", "A", "--expect", reviewed, "--no-run");
  expect(refused.code).toBe(1);
  const text = refused.err + refused.out;
  expect(text).toContain("changed since you reviewed it");
  expect(text).toContain(reviewed);
  expect(text).toContain(now);
  expect(text).toContain("plan.md");
  expect(isGateApproved(t.f, ref, "A")).toBe(false);

  // Without the flag the approval covers the review that refusal printed.
  const allowed = gw("approve", "acme/gates", "--gate", "A", "--no-run");
  expect(allowed.code).toBe(0);
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
});

// What gw prints is all a person has to paste: with an audience map and without one, from gw show and from a refusal.
for (const mapped of [false, true]) {
  test(`the hash gw prints is the one it takes, ${mapped ? "with an audience map" : "without an audience map"}`, async () => {
    const ref = await gateA();
    if (mapped) writeFileSync(join(t.f.root, "clients", "acme", "audience-map.json"), JSON.stringify({ workspace: "ws_demo", collectedAt: "2026-12-20T00:00:00.000Z", entries: [], setAside: [], keep: [], examples: [], unread: [] }));
    const printed = () => /gate A hash ([0-9a-f]{64})/.exec(gw("show", "acme/gates").out)?.[1];
    const reviewed = printed();
    expect(reviewed).toBeDefined();
    expect(printed()).toBe(reviewed);

    appendFileSync(join(playDir(t.f, ref), "plan.md"), "\nhand edit after the review\n");
    const refused = gw("approve", "acme/gates", "--gate", "A", "--expect", reviewed!, "--no-run");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("Changed: plan.md");
    expect(isGateApproved(t.f, ref, "A")).toBe(false);
    const now = /--expect ([0-9a-f]{64})/.exec(refused.err)?.[1];
    expect(now).toBeDefined();
    expect(now).not.toBe(reviewed);
    expect(gw("approve", "acme/gates", "--gate", "A", "--expect", now!, "--no-run").code).toBe(0);
    expect(isGateApproved(t.f, ref, "A")).toBe(true);
  });
}

test("--expect applies only to an approval and only takes the 64-hex gate hash", async () => {
  const ref = await gateA();
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Make the cut tighter.", expectedArtifactHash: openReview(t.f, ref, "A").hash })).toThrow(/--expect applies only to approving a gate/);
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", expectedArtifactHash: "not-a-hash" })).toThrow(/64-character gate hash/);
});
