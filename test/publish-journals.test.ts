import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { decideGate, reopenGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory, wsFacts, callRecord } from "./helpers.ts";

let t: TempFactory;
const realExec = ClayTwin.prototype.exec;
afterEach(() => {
  ClayTwin.prototype.exec = realExec;
  delete process.env.GW_SCENARIO;
  t?.cleanup();
});

/** Function and routine plays up to Gate B, with the first publish-as-function call answered by `failure` instead of the twin. */
async function atGateB(kind: "function" | "routine", failure: { exitCode: number; stderr: string }) {
  t = tempFactory({ gold: true });
  process.env.GW_SCENARIO = kind;
  writeFileSync(join(t.f.root, "clients/acme/workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: false })));
  const ref = createPlay(t.f, "acme", "Create a reusable domain-normalization function", { id: `${kind}-01` });
  const runner = () => new ScriptedRunner(kind);
  expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "gate_a", status: "gate" });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "gate_b", status: "gate" });
  let injected = 0;
  ClayTwin.prototype.exec = function (args, cwd, scenario) {
    if (args.includes("publish-as-function") && injected++ === 0) return { exitCode: failure.exitCode, stdout: "", stderr: failure.stderr };
    return realExec.call(this, args, cwd, scenario);
  };
  const journal = join(t.f.root, ".greenware", "function-publish", "acme", `${kind}-01.json`);
  const submissions = () => readFileSync(join(t.f.root, "clients/acme/ledger.jsonl"), "utf8").trim().split("\n").filter(callRecord)
    .map((l) => JSON.parse(l) as { args: string[]; exitCode: number }).filter((e) => e.args.includes("publish-as-function")).map((e) => e.exitCode);
  return { ref, runner, journal, submissions };
}

for (const kind of ["function", "routine"] as const) {
  test(`${kind}: a rate-limited publish releases the journal, and gw retry publishes (GREE-15 #1)`, async () => {
    const { ref, runner, journal, submissions } = await atGateB(kind, { exitCode: 4, stderr: JSON.stringify({ error: { code: "rate_limited", message: "Too many requests" } }) + "\n" });
    decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
    const first = await advance(t.f, ref, { runner: runner() });
    expect(first).toMatchObject({ stage: "publish", status: "blocked" });
    expect(first.statusMessage).toContain("nothing was submitted");
    expect(existsSync(journal)).toBe(false);
    expect(nextStep(t.f, first)).toMatchObject({ action: "retry", needsHuman: false });
    resetForRetry(t.f, ref);
    expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "publish", status: "done" });
    expect(submissions()).toEqual([4, 0]);
    expect(existsSync(join(playDir(t.f, ref), "published.json"))).toBe(true);
  }, 60_000);

  test(`${kind}: a publish whose outcome is unknown stays journaled, gw next names reopening Gate B, and the new approval supersedes it`, async () => {
    const { ref, runner, journal, submissions } = await atGateB(kind, { exitCode: 5, stderr: JSON.stringify({ error: { code: "network_error", message: "connection lost" } }) + "\n" });
    decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
    expect((await advance(t.f, ref, { runner: runner() })).status).toBe("blocked");
    expect(existsSync(journal)).toBe(true);
    resetForRetry(t.f, ref);
    const again = await advance(t.f, ref, { runner: runner() });
    expect(again.statusMessage).toContain("may have been accepted");
    expect(submissions()).toEqual([5]);
    expect(nextStep(t.f, again)).toMatchObject({ action: "reopen", command: `gw reopen acme/${kind}-01 --gate B --comment "<what Clay shows>"`, needsHuman: true });
    // Checking Clay takes a person longer than the 30 seconds an unclear answer holds the drafts.
    rmSync(join(t.f.root, ".greenware", "locks", "drafts", "acme"), { recursive: true, force: true });
    reopenGate(t.f, ref, { gate: "B", comment: "Checked Clay: the group is still a group" });
    expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "gate_b", status: "gate" });
    decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
    expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "publish", status: "done" });
    expect(submissions()).toEqual([5, 0]);
    expect(existsSync(join(playDir(t.f, ref), "published.json"))).toBe(true);
    expect(loadPlay(t.f, ref).status).toBe("done");
  }, 60_000);
}
