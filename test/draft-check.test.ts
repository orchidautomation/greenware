import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { acceptFindings, advance, recoverInterrupted, resetForRetry } from "../src/core/engine.ts";
import { decideGate, loadApproval } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { factoryAt, tempFactory, type TempFactory, wsFacts } from "./helpers.ts";

// ORCHID-770, part 2: Clay's own validation of the draft comes before the question at Gate B.

let t: TempFactory;
const realExec = ClayTwin.prototype.exec;
afterEach(() => {
  ClayTwin.prototype.exec = realExec;
  delete process.env.GW_SCENARIO;
  t?.cleanup();
});

const ref = { client: "acme", id: "p-01" };
const runner = new ScriptedRunner("lookalikes");
const step = () => advance(t.f, ref, { runner, maxSteps: 1 });
const INVALID = { exitCode: 0, stdout: JSON.stringify({ valid: false, errors: [{ message: 'Node "Find similar companies" lost its input' }, { message: "Trigger has no audience" }] }), stderr: "" };
const DOWN = { exitCode: 5, stdout: "", stderr: JSON.stringify({ error: { code: "network_error", message: "could not reach Clay" } }) };

/** How the twin answers `workflows graph validate`; null: as usual. */
let validation: { exitCode: number; stdout: string; stderr: string } | null = null;
let asked = 0;
function watchValidation(first: typeof validation) {
  validation = first;
  asked = 0;
  ClayTwin.prototype.exec = function (args, cwd, scenario) {
    if (args.slice(0, 3).join(" ") !== "workflows graph validate") return realExec.call(this, args, cwd, scenario);
    asked++;
    return validation ?? realExec.call(this, args, cwd, scenario);
  };
}

test("a draft Clay's validation fails goes back to Build with every reason, and the person isn't asked", async () => {
  t = await factoryAt("audit");
  watchValidation(INVALID);
  const back = await step();
  expect(back).toMatchObject({ stage: "build", status: "ready", buildLoops: 1 });
  expect(back.statusMessage).toContain("Gate B wasn't asked");
  const file = readdirSync(join(playDir(t.f, ref), "feedback")).find((x) => x.startsWith("gate_b-"))!;
  const list = readFileSync(join(playDir(t.f, ref), "feedback", file), "utf8");
  expect(list).toContain("lost its input");
  expect(list).toContain("Trigger has no audience");
  validation = null;
  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
}, 60_000);

test("with no build loop left it stops with the reason, and the command it prints works", async () => {
  t = await factoryAt("audit");
  savePlay(t.f, { ...loadPlay(t.f, ref), buildLoops: t.f.config.maxBuildLoops });
  watchValidation(INVALID);
  const stopped = await step();
  expect(stopped).toMatchObject({ stage: "build", status: "manual" });
  expect(stopped.statusMessage).toContain("lost its input");
  expect(nextStep(t.f, stopped).command).toBe("gw retry acme/p-01 --from build");
  validation = null;
  resetForRetry(t.f, ref, "build");
  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
}, 60_000);

test("a check that couldn't be read says so, and gw retry asks Clay again without running Audit again", async () => {
  t = await factoryAt("audit");
  for (const unread of [DOWN, { exitCode: 0, stdout: "{}", stderr: "" }, { exitCode: 6, stdout: "", stderr: JSON.stringify({ error: { code: "not_found", message: "No workflow" } }) }]) {
    watchValidation(unread);
    const stopped = await step();
    expect(stopped).toMatchObject({ stage: "gate_b", status: "blocked", buildLoops: 0 });
    expect(stopped.statusMessage).toContain("says nothing about the draft");
    expect(nextStep(t.f, stopped)).toMatchObject({ command: "gw retry acme/p-01", needsHuman: false });
    expect(() => decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The sample has no holdout data", ackNoStandards: true })).toThrow();
    resetForRetry(t.f, ref);
  }
  const attempts = loadPlay(t.f, ref).attemptSeq;
  validation = null;
  expect(await step()).toMatchObject({ stage: "gate_b", status: "gate", attemptSeq: attempts });
}, 60_000);

test("a play recovered on its way to Gate B is checked too", async () => {
  t = await factoryAt("audit");
  // gw killed after the play moved to Gate B and before anybody was asked.
  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "gate_b", status: "running" });
  recoverInterrupted(t.f, ref);
  watchValidation(INVALID);
  expect(await step()).toMatchObject({ stage: "build", buildLoops: 1 });
  expect(asked).toBe(1);
}, 60_000);

test("accepting Audit's findings doesn't skip the check", async () => {
  t = await factoryAt("audit");
  const over = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { maxSteps: 1, runner: { name: "audit-stop", runStage: async (ctx) => {
    const r = await over.runStage(ctx);
    const path = join(ctx.dir, "audit.json");
    const audit = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...audit, verdict: "changes_requested", findings: [{ severity: "needs_human", area: "correctness", finding: "Nobody confirmed the owner field", fix: "Ask the client who owns these accounts" }] }));
    return r;
  } } });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "audit", status: "manual" });
  watchValidation(INVALID);
  expect(acceptFindings(t.f, ref, { comment: "The account owner is confirmed by the client" })).toMatchObject({ stage: "build", status: "ready", buildLoops: 1 });
}, 60_000);

test("a function play is checked before Gate B, and one Clay refuses to convert goes back to Build", async () => {
  t = tempFactory({ gold: true });
  process.env.GW_SCENARIO = "function";
  writeFileSync(join(t.f.root, "clients/acme/workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: false })));
  const fn = createPlay(t.f, "acme", "Create a reusable domain-normalization function", { id: "fn-01" });
  const scripted = new ScriptedRunner("function");
  await advance(t.f, fn, { runner: scripted });
  decideGate(t.f, fn, { gate: "A", decision: "approved" });
  await advance(t.f, fn, { runner: scripted, maxSteps: 1 });
  expect(loadPlay(t.f, fn).stage).toBe("verify");
  watchValidation(INVALID);
  expect(await advance(t.f, fn, { runner: scripted, maxSteps: 1 })).toMatchObject({ stage: "build", buildLoops: 1 });
  validation = null;
  expect(await advance(t.f, fn, { runner: scripted })).toMatchObject({ stage: "gate_b", status: "gate" });

  const approve = () => decideGate(t.f, fn, { gate: "B", decision: "approved", acceptUnverified: "Fixture holdout is unverified" });
  approve();
  let refused = 0;
  ClayTwin.prototype.exec = function (args, cwd, scenario) {
    if (args.includes("publish-as-function") && refused++ === 0) return { exitCode: 2, stdout: "", stderr: JSON.stringify({ error: { code: "validation_error", message: "The group's members have validation errors that block conversion" } }) };
    return realExec.call(this, args, cwd, scenario);
  };
  const back = await advance(t.f, fn, { runner: scripted, maxSteps: 1 });
  expect(back).toMatchObject({ stage: "build", status: "ready", buildLoops: 2 });
  expect(back.statusMessage).toContain("block conversion");
  expect(loadApproval(t.f, fn, "B")!.decision).toBe("rejected");
  expect(await advance(t.f, fn, { runner: scripted })).toMatchObject({ stage: "gate_b", status: "gate" });
  approve();
  expect(await advance(t.f, fn, { runner: scripted })).toMatchObject({ stage: "publish", status: "done" });
}, 60_000);
