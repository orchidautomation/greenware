import { afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killedAt } from "./kill.ts";
import { confirmedOpening } from "../src/core/confirmed.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { loadFactory } from "../src/core/factory.ts";
import { failedBefore, unreadBefore } from "../src/core/failed-checks.ts";
import { approvalPath, reopenGate } from "../src/core/gates.ts";
import { loadPlay, playDir, savePlay } from "../src/core/play.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideConfirmed, decideShown, factoryAt, type TempFactory, withA3Failed } from "./helpers.ts";

/** ORCHID-796: whatever way a play goes back, what failed in the report an older gw accepted is still said at its next Gate B. */

setDefaultTimeout(150_000);

const REF = { client: "acme", id: "p-01" };
const NAME = "acme/p-01";
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const A3 = "A3 failed in an earlier test, and no test on real records has shown it working since.";
const scripted = new ScriptedRunner("lookalikes");

let atB: TempFactory;
let t: TempFactory;
const now = () => loadPlay(t.f, REF);
/** A play at Gate B whose accepted report says A3 failed, as an older gw saved it: with no record of that. */
beforeAll(async () => {
  atB = t = await factoryAt("gate_b");
  await withA3Failed(t.f);
  const play = await advance(t.f, REF, { runner: scripted });
  expect([play.stage, play.status, play.failedChecks!.map((x) => x.id)]).toEqual(["gate_b", "gate", ["A3"]]);
  savePlay(t.f, { ...play, failedChecks: undefined });
  process.on("exit", atB.cleanup);
});
const fresh = (change: (play: PlayState) => PlayState = (p) => p) => {
  if (t && t !== atB) t.cleanup();
  const root = mkdtempSync(join(tmpdir(), "gw-test-"));
  cpSync(atB.f.root, root, { recursive: true });
  t = { f: loadFactory(root), cleanup: () => rmSync(root, { recursive: true, force: true }) };
  savePlay(t.f, change(now()));
};
afterEach(() => { if (t && t !== atB) t.cleanup(); });

/** A command as a person types it. */
function gw(...args: string[]) {
  const r = Bun.spawnSync([process.execPath, MAIN, ...args], { env: { ...process.env, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1", GW_RUNNER: "scripted", GW_CLAY: "twin" } });
  return { code: r.exitCode, out: (r.stdout.toString() + r.stderr.toString()).replace(/\s+/g, " ") };
}

for (const to of ["plan", "spec"]) test(`gw reject --gate B --to ${to}: through the new plan, the next Gate B says that A3 failed`, () => {
  fresh();
  expect(gw("reject", NAME, "--gate", "B", "--to", to, "--comment", "leave existing customers out before the search", "--no-run")).toMatchObject({ code: 0 });
  expect(existsSync(approvalPath(t.f, REF, "A"))).toBe(false);
  expect([now().stage, now().failedChecks!.map((x) => x.id)]).toEqual([to as PlayState["stage"], ["A3"]]);
  expect(gw("run", NAME)).toMatchObject({ code: 0 });
  expect([now().stage, now().status]).toEqual(["gate_a", "gate"]);
  decideShown(t.f, REF, { gate: "A", decision: "approved", waiveGold: "The sample has no holdout data" });
  expect(gw("run", NAME)).toMatchObject({ code: 0 });
  expect([now().stage, now().status]).toEqual(["gate_b", "gate"]);
  expect(gw("show", NAME).out).toContain(A3);
});

test("gw killed at any write of a rejection to Plan, or of a reopened plan: the same command, given again, still keeps A3", async () => {
  const reject = () => decideConfirmed(t.f, REF, { gate: "B", decision: "rejected", to: "plan", comment: "leave existing customers out before the search" });
  const reopen = () => reopenGate(t.f, REF, { gate: "A", comment: "leave existing customers out before the search" });
  for (const [again, start] of [[reject, (p) => p], [reopen, (p) => ({ ...p, stage: "audit", status: "manual" })]] as [() => unknown, (p: PlayState) => PlayState][]) {
    let killed = true;
    let writes = 0;
    for (let n = 1; killed; n++) {
      fresh(start);
      ({ killed } = await killedAt(t.f, REF, n, again));
      if (killed && now().stage !== "plan") again();
      expect([n, now().stage, now().failedChecks?.map((x) => x.id)]).toEqual([n, "plan", ["A3"]]);
      writes = n;
    }
    expect(writes).toBeGreaterThan(3);
  }
});

test("gw retry drops a Verify that wrote over the accepted report, and what that one found still counts as unread", async () => {
  fresh((p) => ({ ...p, stage: "verify", status: "manual", verifiedReportHash: undefined, attempts: [...p.attempts, { ...p.attempts.filter((a) => a.stage === "verify").at(-1)!, attempt: 9, startedAt: new Date().toISOString(), outcome: "flawed" }] }));
  const report = join(playDir(t.f, REF), "verification.json");
  const was = JSON.parse(readFileSync(report, "utf8"));
  writeFileSync(report, JSON.stringify({ ...was, verdicts: was.verdicts.map((v: { id: string }) => (v.id === "A3" ? { id: "A3", status: "unverified", evidence: "not tested" } : v)) }));
  resetForRetry(t.f, REF);
  expect(now().attempts.some((a) => a.attempt === 9)).toBe(false);
  expect(failedBefore(t.f, now())).toEqual([]);
  expect(unreadBefore(t.f, now())).toContain("A3");
  const play = await advance(t.f, REF, { runner: scripted });
  expect([play.stage, play.status]).toEqual(["gate_b", "gate"]);
  expect(confirmedOpening(t.f, play).join("\n")).toMatch(/Greenware can't read what an earlier test found of .*A3/);
});
