import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { type FaultSpec, injectFault } from "../src/clay/twin-faults.ts";
import { forReader } from "../src/cli/next-words.ts";
import { retirePlay } from "../src/core/actions.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { advance, resetForRetry, stopPlay } from "../src/core/engine.ts";
import type { Factory } from "../src/core/factory.ts";
import { approvalPath, loadApproval, reopenGate } from "../src/core/gates.ts";
import { readLedger, resolveInterruptedCall } from "../src/core/ledger.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { earlierPublishes } from "../src/core/publish-refusal.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { readSuppressionCsv, saveSuppressionList } from "../src/core/suppression.ts";
import { refreshWorkspace } from "../src/core/workspace.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideShown, type TempFactory, tempFactory } from "./helpers.ts";
import { approved, tidyAfterwards, World } from "./publish-world.ts";

/**
 * Publish gives a play back to a gate only once nothing it sent can still go live (ORCHID-744), and whoever ends a play is
 * told what Clay still holds of it.
 */

tidyAfterwards();
let t: TempFactory | undefined;
const realExec = ClayTwin.prototype.exec;
afterEach(() => {
  ClayTwin.prototype.exec = realExec;
  t?.cleanup();
  t = undefined;
});

const one: PlayRef = { client: "acme", id: "p-01" };
const two: PlayRef = { client: "acme", id: "p-02" };
const APPROVAL_LOST: FaultSpec = { command: "approvals approve", kind: "timeout", commit: false };
const LOST: FaultSpec = { command: "workflows publish", kind: "timeout", commit: false };
const WHY = "The client dropped the campaign";

/** What the simulated Clay shows of a request, once somebody decided it there. Undecided ones say so, as in Clay. */
const decided = new Map<string, "denied">();
function showDecisions(): void {
  decided.clear();
  ClayTwin.prototype.exec = function (args, cwd, scenario) {
    const r = realExec.call(this, args, cwd, scenario);
    if (!r || args.slice(0, 2).join(" ") !== "approvals get" || r.exitCode) return r;
    const decision = decided.get(args[2]!);
    return { ...r, stdout: JSON.stringify({ result: null, ...JSON.parse(r.stdout), ...(decision ? { decision } : {}) }) };
  };
}

/** Two plays of one client, both approved at Gate B: without go-live edits, or each with a golive.md. */
async function twoApproved(scenario: "no-audiences" | "lookalikes"): Promise<{ f: Factory; run: (ref: PlayRef) => Promise<ReturnType<typeof loadPlay>> }> {
  t = tempFactory({ gold: true });
  const { f } = t;
  process.env.GW_SCENARIO = scenario;
  if (scenario === "no-audiences") {
    await refreshWorkspace(f, "acme");
    writeFileSync(join(f.root, "customers.csv"), "domain\nacme.com\n");
    saveSuppressionList(f, "acme", readSuppressionCsv("customers", join(f.root, "customers.csv")));
  }
  const runner = new ScriptedRunner(scenario);
  for (const ref of [one, two]) {
    createPlay(f, "acme", "lookalikes off the last 45 days of closed-won", { id: ref.id });
    await advance(f, ref, { runner });
    acceptAllDefaults(f, ref);
    await advance(f, ref, { runner });
    decideShown(f, ref, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" });
    expect(await advance(f, ref, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
  }
  for (const ref of [one, two]) decideShown(f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  showDecisions();
  return { f, run: (ref) => advance(f, ref, { runner }) };
}
const requestOf = (f: Factory, ref: PlayRef) => earlierPublishes(f, loadPlay(f, ref)).held[0]!.id;
const published = (f: Factory, ref: PlayRef) => existsSync(join(playDir(f, ref), "published.json"));

describe("another workflow of the client went live since the approval", () => {
  for (const scenario of ["no-audiences", "lookalikes"] as const) {
    test(`a request for this one is open in Clay (${scenario}): it stays at Publish and says so, and once it is denied it goes on`, async () => {
      const { f, run } = await twoApproved(scenario);
      process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
      injectFault(f.root, APPROVAL_LOST);
      expect(await run(two)).toMatchObject({ stage: "publish", status: "blocked" });
      const id = requestOf(f, two);
      expect((await run(one)).status).toBe("done");

      // The same after each retry, for as long as nobody decided it.
      for (const _ of [1, 2]) {
        resetForRetry(f, two);
        const back = await run(two);
        expect(back).toMatchObject({ stage: "publish", status: "blocked", publishSeen: { requests: { [id]: "undecided" } } });
        expect(back.statusMessage).toMatch(new RegExp(`^Publish: Not published: acme/p-01: .* live now and wasn't when Gate B was approved.* gw published nothing now\\. Clay approval ${id} is undecided, .*Deny ${id} in Clay\\. Then .*gw retry acme/p-02$`));
        expect(loadApproval(f, two, "B")?.decision).toBe("approved");
        const next = nextStep(f, back);
        expect(next).toMatchObject({ command: "gw retry acme/p-02", needsHuman: true });
        expect(forReader(next).reason).toContain(`Deny ${id} in Clay`);
        expect(() => reopenGate(f, two, { gate: "B", comment: "Leave out the west team's accounts" })).toThrow(`Deny ${id} in Clay`);
      }

      decided.set(id, "denied");
      resetForRetry(f, two);
      const back = await run(two);
      expect(published(f, two)).toBe(false);
      expect(back.statusMessage).toContain("Not published: acme/p-01: ");
      expect(back.statusMessage).not.toContain(id);
      if (scenario === "no-audiences") return expect(back).toMatchObject({ stage: "gate_b", status: "gate" });
      // Its go-live edits are in the draft, so the reopening the stop names puts the tested values back first.
      expect(back).toMatchObject({ stage: "publish", status: "blocked", statusMessage: expect.stringContaining("gw reopen acme/p-02 --gate B") });
      reopenGate(f, two, { gate: "B", comment: "Leave out the west team's accounts" });
      expect(loadPlay(f, two).stage).toBe("build");
    }, 120_000);
  }

  test("a publish got no answer: it stays until the person records that it never went live, with the command it prints", async () => {
    const { f, run } = await twoApproved("no-audiences");
    injectFault(f.root, LOST);
    await run(two);
    expect((await run(one)).status).toBe("done");
    resetForRetry(f, two);
    const back = await run(two);
    expect(back).toMatchObject({ stage: "publish", status: "blocked" });
    const next = nextStep(f, back);
    const { callId } = readLedger(f, "acme").calls.find((c) => c.play === "acme/p-02" && c.args[1] === "publish")!;
    expect(back.statusMessage).toContain(`gw client resolve-call acme ${callId} did-not-happen`);
    expect(next.needsHuman).toBe(true);
    resolveInterruptedCall(f, "acme", callId!, "did-not-happen", { by: "dana" });
    resetForRetry(f, two);
    expect(await run(two)).toMatchObject({ stage: "gate_b", status: "gate", statusMessage: expect.stringContaining("Not published: acme/p-01: ") });
  }, 120_000);
});

test("a yes that only puts a live version on record, with a request open in Clay: Gate B asks again only once that is denied", async () => {
  const w = new World(await approved("workflow"), "workflow");
  showDecisions();
  process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
  injectFault(w.f.root, APPROVAL_LOST);
  await w.run();
  const id = requestOf(w.f, w.ref);
  writeSignedRecord(w.f, approvalPath(w.f, w.ref, "B"), "approval", { ...loadApproval(w.f, w.ref, "B")!, onlyRecords: true });
  resetForRetry(w.f, w.ref);
  await w.run();
  expect(w.play).toMatchObject({ stage: "publish", status: "blocked", statusMessage: expect.stringMatching(new RegExp(`^Publish: .*only put it on record.* gw published nothing now\\. Clay approval ${id} is undecided.* Deny ${id} in Clay\\. Then the play goes back to Gate B: gw retry acme/p-01$`)) });
  expect(nextStep(w.f, w.play)).toMatchObject({ command: "gw retry acme/p-01", needsHuman: true, reason: expect.stringContaining(`Deny ${id} in Clay`) });
  decided.set(id, "denied");
  resetForRetry(w.f, w.ref);
  await w.run();
  expect(w.play.stage).toBe("gate_b");
}, 120_000);

describe("ending a play with a request open in Clay", () => {
  test("gw stop names it at any stage, and gw retire changes nothing until it is denied", async () => {
    const w = new World(await approved("workflow"), "workflow");
    showDecisions();
    process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
    injectFault(w.f.root, APPROVAL_LOST);
    await w.run();
    const id = requestOf(w.f, w.ref);
    const at = w.play;
    for (const stage of ["publish", "gate_b", "build"] as const) {
      savePlay(w.f, { ...at, stage, status: stage === "gate_b" ? "gate" : "blocked" });
      const said = stopPlay(w.f, w.ref, { comment: WHY }).statusMessage!;
      expect([stage, said.split(`Deny ${id} in Clay`).length - 1]).toEqual([stage, 1]);
      const preview = retirePlay(w.f, w.ref, false).join("\n");
      expect(preview).toContain(`Clay approval ${id} is undecided`);
      expect(preview).toContain(`Deny ${id} in Clay. Then run gw retire again.`);
      expect(() => retirePlay(w.f, w.ref, true)).toThrow(`Deny ${id} in Clay`);
      expect(w.play.status).toBe("stopped");
    }
    decided.set(id, "denied");
    savePlay(w.f, { ...at, stage: "gate_b", status: "gate" });
    expect(stopPlay(w.f, w.ref, { comment: WHY }).statusMessage).not.toContain(id);
    expect(retirePlay(w.f, w.ref, false).join("\n")).toContain("then confirm exactly these");
  }, 120_000);

  test("a function Clay would still make", async () => {
    const w = new World(await approved("function"), "function");
    showDecisions();
    process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
    await w.run();
    const id = /aar_\w+/.exec(w.play.statusMessage!)![0];
    expect(stopPlay(w.f, w.ref, { comment: WHY }).statusMessage).toContain(`Deny ${id} in Clay`);
    expect(retirePlay(w.f, w.ref, false).join("\n")).toContain(`Deny ${id} in Clay. Then run gw retire again.`);
    decided.set(id, "denied");
    expect(retirePlay(w.f, w.ref, false).join("\n")).not.toContain(id);
  }, 120_000);

  test("a finished play whose request was approved has nothing open", async () => {
    const w = new World(await approved("workflow"), "workflow");
    process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
    await w.run();
    expect(w.published()).toBe(true);
    expect(retirePlay(w.f, w.ref, false).join("\n")).not.toMatch(/aar_|never got a clear answer/);
    expect(stopPlay(w.f, w.ref, { comment: WHY }).statusMessage).not.toMatch(/aar_|never got a clear answer/);
    expect(readFileSync(join(playDir(w.f, w.ref), "published.json"), "utf8")).toContain(w.wf);
  }, 120_000);

  test("a request Clay doesn't show: gw retire shows it, and goes on once the person has seen that", async () => {
    const w = new World(await approved("workflow"), "workflow");
    showDecisions();
    process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
    injectFault(w.f.root, APPROVAL_LOST);
    await w.run();
    const id = requestOf(w.f, w.ref);
    ClayTwin.prototype.exec = function (args, cwd, scenario) {
      return args.slice(0, 2).join(" ") === "approvals get" ? { exitCode: 6, stdout: "", stderr: JSON.stringify({ error: { code: "not_found", message: "no such request" } }) } : realExec.call(this, args, cwd, scenario);
    };
    expect(stopPlay(w.f, w.ref, { comment: WHY }).statusMessage).toContain(`${id} couldn't be read`);
    const preview = retirePlay(w.f, w.ref, false).join("\n");
    expect(preview).toContain(`Clay approval ${id} couldn't be read, and it may still publish this draft. If it is still open in Clay, deny it there before you confirm.`);
    expect(() => retirePlay(w.f, w.ref, true)).toThrow(id);
    retirePlay(w.f, w.ref, true, /--shown (\w+)/.exec(preview)![1]);
    expect(w.play.status).toBe("retired");
  }, 120_000);
});
