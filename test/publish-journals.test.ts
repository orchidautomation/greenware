import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { reopenGate } from "../src/core/gates.ts";
import { unconfirmedMessage } from "../src/core/journal.ts";
import { resolveInterruptedCall } from "../src/core/ledger.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideConfirmed as decideGate, callRecord, decideShown, type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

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
  test(`${kind}: a rate-limited publish releases the journal, and the play waits and publishes by itself (GREE-15 #1)`, async () => {
    const { ref, runner, journal, submissions } = await atGateB(kind, { exitCode: 4, stderr: JSON.stringify({ error: { code: "rate_limited", message: "Too many requests" } }) + "\n" });
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
    const first = await advance(t.f, ref, { runner: runner() });
    expect(first).toMatchObject({ stage: "publish", status: "ready", wait: { kind: "rate_limit", source: "clay" } });
    expect(existsSync(journal)).toBe(false);
    expect(nextStep(t.f, first)).toMatchObject({ action: "run", needsHuman: false });
    expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "publish", status: "done" });
    expect(submissions()).toEqual([4, 0]);
    expect(existsSync(join(playDir(t.f, ref), "published.json"))).toBe(true);
  }, 60_000);

  test(`${kind}: a publish whose outcome is unknown stays journaled, gw next asks what Clay shows, and the answer sends it once more without new tests`, async () => {
    const { ref, runner, journal, submissions } = await atGateB(kind, { exitCode: 5, stderr: JSON.stringify({ error: { code: "network_error", message: "connection lost" } }) + "\n" });
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
    const attempts = loadPlay(t.f, ref).attemptSeq;
    expect((await advance(t.f, ref, { runner: runner() })).status).toBe("blocked");
    expect(existsSync(journal)).toBe(true);
    resetForRetry(t.f, ref);
    const again = await advance(t.f, ref, { runner: runner() });
    expect(again.statusMessage).toContain("never got a clear answer from Clay, so it may still go live");
    expect(submissions()).toEqual([5]);
    const next = nextStep(t.f, again);
    expect(next).toMatchObject({ action: "resolve_call", needsHuman: true, alternatives: [{ command: `gw retry acme/${kind}-01` }, { action: "stop" }] });
    const callId = /^gw client resolve-call acme (\S+) did-not-happen$/.exec(next.command!)![1]!;
    // Neither gate gives the draft away while the conversion may still land.
    for (const gate of ["A", "B"] as const) expect(() => reopenGate(t.f, ref, { gate, comment: "Checked Clay: the group is still a group" })).toThrow(next.command!);

    resolveInterruptedCall(t.f, "acme", callId, "did-not-happen", { by: "dana" });
    expect(nextStep(t.f, loadPlay(t.f, ref))).toMatchObject({ action: "retry", command: `gw retry acme/${kind}-01` });
    resetForRetry(t.f, ref);
    expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "publish", status: "done", attemptSeq: attempts });
    expect(submissions()).toEqual([5, 0]);
    expect(existsSync(join(playDir(t.f, ref), "published.json"))).toBe(true);
  }, 60_000);

  test(`${kind}: a play an older gw left at an unanswered conversion, or sent back to Gate B with one, asks before it sends another`, async () => {
    const { ref, runner, journal, submissions } = await atGateB(kind, { exitCode: 5, stderr: JSON.stringify({ error: { code: "network_error", message: "connection lost" } }) + "\n" });
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
    await advance(t.f, ref, { runner: runner() });
    const old = savePlay(t.f, { ...loadPlay(t.f, ref), statusMessage: `Publish: ${unconfirmedMessage("The conversion", "B", "its submission has no confirmed receipt")}` });
    expect(nextStep(t.f, old)).toMatchObject({ action: "retry", command: `gw retry acme/${kind}-01` });
    // Reopened and approved again under an older gw: the journal is from another approval.
    writeFileSync(journal, JSON.stringify({ ...JSON.parse(readFileSync(journal, "utf8")), approvedAt: "2026-01-01T00:00:00.000Z" }));
    resetForRetry(t.f, ref);
    const asked = nextStep(t.f, await advance(t.f, ref, { runner: runner() }));
    expect(submissions()).toEqual([5]);
    resolveInterruptedCall(t.f, "acme", /resolve-call acme (\S+) did-not-happen$/.exec(asked.command!)![1]!, "did-not-happen", { by: "dana" });
    resetForRetry(t.f, ref);
    expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "publish", status: "done" });
    expect(submissions()).toEqual([5, 0]);
  }, 60_000);

  test(`${kind}: "happened" for a conversion Clay doesn't show sends nothing, and can be taken back`, async () => {
    const { ref, runner, submissions } = await atGateB(kind, { exitCode: 0, stderr: "" });
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
    // Clay's answer is a success nobody can read.
    const first = nextStep(t.f, await advance(t.f, ref, { runner: runner() }));
    const callId = /resolve-call acme (\S+) did-not-happen$/.exec(first.command!)![1]!;
    resolveInterruptedCall(t.f, "acme", callId, "happened", { by: "dana" });
    resetForRetry(t.f, ref);
    const stopped = await advance(t.f, ref, { runner: runner() });
    expect(stopped.statusMessage).toContain("was recorded as happened, but Clay doesn't show it");
    expect(submissions()).toEqual([0]);
    expect(nextStep(t.f, stopped).command).toBe(first.command);
    resolveInterruptedCall(t.f, "acme", callId, "did-not-happen", { by: "dana" });
    resetForRetry(t.f, ref);
    expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "publish", status: "done" });
    expect(submissions()).toEqual([0, 0]);
  }, 60_000);
}
