import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { type FaultSpec, injectFault } from "../src/clay/twin-faults.ts";
import { snapshotOf } from "../src/core/checks.ts";
import { advance, recoverInterrupted, resetForRetry } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { decideGate, loadApproval, reopenGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { draftRefusal, earlierPublishes } from "../src/core/publish-refusal.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { callRecord, factoryAt, type TempFactory } from "./helpers.ts";

// ORCHID-770, part 2: what happens after Clay refuses a publish.

let t: TempFactory;
const realExec = ClayTwin.prototype.exec;
afterEach(() => {
  ClayTwin.prototype.exec = realExec;
  delete process.env.GW_TWIN_PUBLISH_APPROVAL;
  t?.cleanup();
});

const ref = { client: "acme", id: "p-01" };
const runner = new ScriptedRunner("lookalikes");
const REASON = 'Node "Find similar companies": input "limit" no longer accepts a static value';
const REFUSED: FaultSpec = { command: "workflows publish", kind: "error", exitCode: 2, code: "validation_error", message: `Cannot publish: ${REASON}` };

const approve = () => decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The sample has no holdout data", ackNoStandards: true });
const step = () => advance(t.f, ref, { runner, maxSteps: 1 });
const read = (args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", play: ref, mode: "twin" }).json as Record<string, any>;
const wf = () => snapshotOf(t.f, ref)!.workflowId;
const live = () => read(["workflows", "get", wf()]).publishedSnapshotId as string | null;
const runMode = () => (read(["workflows", "graph", "get", wf(), "--mode", "full"]).nodes as Record<string, any>[]).find((n) => n.name === "Play settings")!.mergeInputMappingConfig.run_mode.candidates[0].value;
const ledger = () => readFileSync(join(t.f.root, "clients/acme/ledger.jsonl"), "utf8").trim().split("\n");
/** The exit code of each publish Clay answered. */
const publishes = () => ledger().filter(callRecord).map((l) => JSON.parse(l) as { args: string[]; exitCode: number }).filter((c) => c.args.slice(0, 2).join(" ") === "workflows publish").map((c) => c.exitCode);
const feedback = () => (existsSync(join(playDir(t.f, ref), "feedback")) ? readdirSync(join(playDir(t.f, ref), "feedback")) : []).filter((x) => x.startsWith("publish-")).map((x) => readFileSync(join(playDir(t.f, ref), "feedback", x), "utf8"));
const published = () => existsSync(join(playDir(t.f, ref), "published.json"));
/** Answers a Clay command itself; undefined lets the twin answer. */
function answer(reply: (args: string[]) => { exitCode: number; stdout?: string; stderr?: string } | undefined) {
  ClayTwin.prototype.exec = function (args, cwd, scenario) {
    const r = reply(args);
    return r ? { stdout: "", stderr: "", ...r } : realExec.call(this, args, cwd, scenario);
  };
}
const is = (args: string[], command: string) => args.slice(0, command.split(" ").length).join(" ") === command;
const refusal = (message: string, code = "validation_error") => JSON.stringify({ error: { code, message } });

async function approved() {
  t = await factoryAt("gate_b");
  approve();
}

describe("a refused draft goes back to Build", () => {
  test("with Clay's reason and the tested values, one loop taken, and only a new approval publishes the new draft", async () => {
    await approved();
    injectFault(t.f.root, REFUSED);
    const first = snapshotOf(t.f, ref)!.snapshotId;
    const back = await step();
    expect(back).toMatchObject({ stage: "build", status: "ready", buildLoops: 1 });
    expect(back.statusMessage).toContain(REASON);
    expect(feedback()).toHaveLength(1);
    expect(feedback()[0]).toContain(REASON);
    expect(live()).toBeNull();
    expect(runMode()).toBe("test"); // golive.md had switched it to live for the publish
    expect(loadApproval(t.f, ref, "B")).toMatchObject({ decision: "rejected", by: "greenware" });

    const again = await advance(t.f, ref, { runner });
    expect(again).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(again.statusMessage).toContain(`asked again because the draft approved before never went live: Clay refused to publish it: Cannot publish: ${REASON}`);
    expect(snapshotOf(t.f, ref)!.snapshotId).not.toBe(first);
    const since = again.attempts.filter((a) => a.startedAt >= loadApproval(t.f, ref, "B")!.at).map((a) => a.stage);
    expect(since).toEqual(["build", "verify", "audit"]);
    expect(publishes()).toEqual([2]);
    expect(live()).toBeNull();

    approve();
    expect((await step()).stage).toBe("document");
    expect(publishes()).toEqual([2, 0]);
    expect(live()).not.toBeNull();
  }, 60_000);

  test("with no build loop left it stops with the reason, and the command it prints works", async () => {
    await approved();
    injectFault(t.f.root, REFUSED);
    savePlay(t.f, { ...loadPlay(t.f, ref), buildLoops: t.f.config.maxBuildLoops });
    const stopped = await step();
    expect(stopped).toMatchObject({ stage: "build", status: "manual", buildLoops: t.f.config.maxBuildLoops });
    expect(stopped.statusMessage).toContain(REASON);
    expect(stopped.statusMessage).toContain("gw retry acme/p-01 --from build");
    expect(nextStep(t.f, stopped)).toMatchObject({ command: "gw retry acme/p-01 --from build", needsHuman: true });
    resetForRetry(t.f, ref, "build");
    expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(live()).toBeNull();
  }, 60_000);

  test("also a play an older gw left blocked at Publish: gw retry gives Build the reason, and the play finishes", async () => {
    await approved();
    // As 0.20.1 left it: the refused publish in the ledger, golive.md's values in the draft, and its own words.
    injectFault(t.f.root, { command: "workflows publish", kind: "error", exitCode: 1, code: "quota_exceeded", message: "no" });
    const stuck = savePlay(t.f, { ...(await step()), statusMessage: `Publish: publish failed: Cannot publish: ${REASON}` });
    expect(stuck).toMatchObject({ stage: "publish", status: "blocked" });
    const next = nextStep(t.f, stuck);
    expect(next.command).toBe("gw retry acme/p-01");
    expect(next.reason).toContain("goes back to Build");
    injectFault(t.f.root, REFUSED);
    resetForRetry(t.f, ref);
    expect(await step()).toMatchObject({ stage: "build", status: "ready", buildLoops: 1 });
    expect(feedback()[0]).toContain(REASON);
    expect(runMode()).toBe("test");
    expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
    approve();
    expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "document", status: "done" });
    expect(publishes()).toEqual([1, 2, 0]);
  }, 60_000);

  test("but when only golive.md's edits make it unpublishable, the person is sent to Gate A, which opens", async () => {
    await approved();
    answer((args) => {
      if (is(args, "workflows publish")) return { exitCode: 2, stderr: refusal("Cannot publish: run_mode can't be live") };
      if (is(args, "workflows graph validate")) return { exitCode: 0, stdout: JSON.stringify(runMode() === "live" ? { valid: false, errors: [{ message: "run_mode can't be live" }] } : { valid: true, errors: [] }) };
    });
    const stopped = await step();
    expect(stopped).toMatchObject({ stage: "build", status: "manual", buildLoops: 0 });
    expect(runMode()).toBe("test");
    const next = nextStep(t.f, stopped);
    expect(next).toMatchObject({ action: "reopen", needsHuman: true });
    expect(next.command).toStartWith("gw reopen acme/p-01 --gate A");
    reopenGate(t.f, ref, { gate: "A", comment: "Keep run_mode on test and switch the trigger's schedule on instead" });
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "plan", status: "ready" });
  }, 60_000);
});

describe("any other failure stays at Publish, and gw retry publishes once", () => {
  const others: [string, FaultSpec][] = [
    ["the network", { command: "workflows publish", kind: "error", exitCode: 5, code: "network_error", message: "could not reach Clay" }],
    ["the login", { command: "workflows publish", kind: "error", exitCode: 3, code: "auth_forbidden", message: "This key cannot publish the draft" }],
    ["the plan limit", { command: "workflows publish", kind: "error", exitCode: 1, code: "quota_exceeded", message: "The plan has no published workflow left" }],
    ["a lock", { command: "workflows publish", kind: "error", exitCode: 1, code: "conflict", message: "The draft is locked by another edit" }],
    ["an argument", { command: "workflows publish", kind: "error", exitCode: 2, code: "validation_error", message: "--name must be at most 255 characters" }],
  ];
  for (const [what, fault] of others) {
    test(what, async () => {
      await approved();
      injectFault(t.f.root, fault);
      const stopped = await step();
      expect(stopped).toMatchObject({ stage: "publish", status: "blocked", buildLoops: 0 });
      expect(stopped.statusMessage).toContain(fault.message!);
      expect(stopped.statusMessage).toContain("Clay shows no published version");
      expect(nextStep(t.f, stopped).command).toBe("gw retry acme/p-01");
      expect(loadApproval(t.f, ref, "B")!.decision).toBe("approved");
      expect(feedback()).toEqual([]);
      // Longer than an unclear answer holds the drafts.
      rmSync(join(t.f.root, ".greenware", "locks", "drafts"), { recursive: true, force: true });
      resetForRetry(t.f, ref);
      expect((await step()).stage).toBe("document");
      expect(publishes()).toEqual([fault.exitCode!, 0]);
    }, 60_000);
  }

  test("a publish that went live without an answer is recorded from Clay, not sent again", async () => {
    await approved();
    injectFault(t.f.root, { command: "workflows publish", kind: "timeout" });
    expect((await step()).stage).toBe("document");
    expect(publishes()).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(playDir(t.f, ref), "published.json"), "utf8"))).toMatchObject({ publishedSnapshotId: live(), recoveredAfterInterruption: true });
  }, 60_000);
});

describe("never to Build while a version may be live", () => {
  test("Clay shows another version live: it stays, and goes back once that one is off", async () => {
    await approved();
    injectFault(t.f.root, { ...REFUSED, times: 2 });
    let sent = false;
    answer((args) => {
      if (is(args, "workflows publish")) sent = true;
      if (sent && is(args, "workflows get")) return { exitCode: 0, stdout: JSON.stringify({ id: wf(), publishedSnapshotId: "wfs_other", url: null }) };
    });
    const stopped = await step();
    expect(stopped).toMatchObject({ stage: "publish", status: "blocked", buildLoops: 0 });
    expect(stopped.statusMessage).toContain("live at another snapshot, wfs_other");
    ClayTwin.prototype.exec = realExec;
    resetForRetry(t.f, ref);
    expect(await step()).toMatchObject({ stage: "build", status: "ready", buildLoops: 1 });
  }, 60_000);

  test("the workflow can't be read after the refusal: it stays, and the retry reads it", async () => {
    await approved();
    injectFault(t.f.root, { ...REFUSED, times: 2 });
    let sent = false;
    answer((args) => {
      if (is(args, "workflows publish")) sent = true;
      if (sent && is(args, "workflows get")) return { exitCode: 5, stderr: refusal("could not reach Clay", "network_error") };
    });
    const stopped = await step();
    expect(stopped).toMatchObject({ stage: "publish", status: "blocked", buildLoops: 0 });
    expect(stopped.statusMessage).toContain("A version may be live");
    ClayTwin.prototype.exec = realExec;
    resetForRetry(t.f, ref);
    expect(await step()).toMatchObject({ stage: "build", buildLoops: 1 });
  }, 60_000);

  test("an approval request nobody decided would still publish the draft: it stays until the person denies it", async () => {
    await approved();
    process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
    let decision: string | null = null;
    answer((args) => {
      if (decision && is(args, "workflows publish")) return { exitCode: 2, stderr: refusal(REASON) };
      if (is(args, "approvals approve")) return { exitCode: 2, stderr: refusal(REASON) };
      if (is(args, "approvals get")) return { exitCode: 0, stdout: JSON.stringify({ id: args[2], action: "workflows.publish", input: { workflowId: wf(), input: { launchSequences: false } }, decision }) };
    });
    const stopped = await step();
    expect(stopped).toMatchObject({ stage: "publish", status: "blocked", buildLoops: 0 });
    expect(stopped.statusMessage).toMatch(/Clay approval aar_\w+ is undecided.*deny aar_\w+ in Clay, then gw retry/);
    decision = "denied";
    resetForRetry(t.f, ref);
    expect(await step()).toMatchObject({ stage: "build", buildLoops: 1 });
    expect(live()).toBeNull();
  }, 60_000);

  test("the go-live values can't be put back: it stays, so Verify never tests a live draft", async () => {
    await approved();
    injectFault(t.f.root, { ...REFUSED, times: 2 });
    let refused = false;
    answer((args) => {
      if (is(args, "workflows publish")) refused = true;
      else if (refused && is(args, "workflows nodes update")) return { exitCode: 5, stderr: refusal("could not reach Clay", "network_error") };
    });
    const stopped = await step();
    expect(stopped).toMatchObject({ stage: "publish", status: "blocked", buildLoops: 0 });
    expect(stopped.statusMessage).toContain("putting the tested values back failed");
    ClayTwin.prototype.exec = realExec;
    resetForRetry(t.f, ref);
    expect(await step()).toMatchObject({ stage: "build", buildLoops: 1 });
    expect(runMode()).toBe("test");
  }, 60_000);
});

describe("gw killed between Clay's answer and its own record", () => {
  /** Publishes in another process, which is killed the moment Clay has answered `workflows publish`. */
  async function killedAfterPublish() {
    const src = join(import.meta.dir, "..", "src");
    const driver = join(t.f.root, "driver.ts");
    writeFileSync(driver, `import { ClayTwin } from "${src}/clay/twin.ts";
import { advance } from "${src}/core/engine.ts";
import { loadFactory } from "${src}/core/factory.ts";
const real = ClayTwin.prototype.exec;
ClayTwin.prototype.exec = function (args, cwd, scenario) {
  const r = real.call(this, args, cwd, scenario);
  if (args[0] === "workflows" && args[1] === "publish") process.kill(process.pid, "SIGKILL");
  return r;
};
await advance(loadFactory(${JSON.stringify(t.f.root)}), ${JSON.stringify(ref)}, { maxSteps: 1 });
`);
    const p = Bun.spawn([process.execPath, driver], { env: { ...process.env, GW_HOME: t.f.root }, stdout: "ignore", stderr: "pipe" });
    await p.exited;
    expect(p.signalCode).toBe("SIGKILL");
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "publish", status: "running" });
    expect(publishes()).toEqual([]); // no answer on record
    // As if the machine took a minute to come back, so nothing waits for the lost call to land.
    const path = join(t.f.root, "clients/acme/ledger.jsonl");
    writeFileSync(path, `${ledger().map((l) => (l.includes('"publish"') && l.includes('"started"') ? l.replace(/"ts":"[^"]+"/, `"ts":"${new Date(Date.now() - 60_000).toISOString()}"`) : l)).join("\n")}\n`);
    rmSync(join(t.f.root, ".greenware", "locks", "drafts"), { recursive: true, force: true });
    recoverInterrupted(t.f, ref);
  }

  test("a refusal: Build gets the draft once, and nothing was published", async () => {
    await approved();
    injectFault(t.f.root, { ...REFUSED, times: 2 });
    await killedAfterPublish();
    expect(await step()).toMatchObject({ stage: "build", status: "ready", buildLoops: 1 });
    expect(feedback()).toHaveLength(1);
    expect(live()).toBeNull();
    expect(runMode()).toBe("test");
  }, 60_000);

  test("a publish: it is recorded from Clay and never sent again", async () => {
    await approved();
    await killedAfterPublish();
    expect((await step()).stage).toBe("document");
    expect(publishes()).toEqual([]);
    expect(published()).toBe(true);
    expect(read(["workflows", "versions", "list", wf()])?.data?.length ?? 1).toBe(1);
  }, 60_000);
});

describe("what counts as a refusal of the draft", () => {
  const says = (error: unknown, r: Partial<{ exitCode: number; denied: string }> = {}) => draftRefusal({ exitCode: 2, stderr: `${JSON.stringify({ error })}\n`, ...r });
  test("Clay's own exit 2 about the draft, with every reason it lists", () => {
    expect(says({ code: "validation_error", message: "Cannot publish: node X is unfinished" })).toEqual(["Cannot publish: node X is unfinished"]);
    expect(says({ code: "validation_error", message: "invalid", details: { issues: [{ field: "nodes.0.tools", message: "missing input" }, { field: "nodes.1", message: "no edge" }] } })).toEqual(["missing input (nodes.0.tools)", "no edge (nodes.1)"]);
  });
  test("nothing gw stopped itself, no other code or exit, no argument it sent, and nothing it can't read", () => {
    const draft = { code: "validation_error", message: "Cannot publish: node X is unfinished" };
    expect(says(draft, { denied: "draft_busy" })).toBeNull();
    for (const exitCode of [0, 1, 3, 4, 5, 6, 77, 81]) expect(says(draft, { exitCode })).toBeNull();
    expect(says({ ...draft, code: "conflict" })).toBeNull();
    for (const message of ["workflowId argument is required", "--name must be at most 255 characters", "unknown option '--no-launch-sequences'", "too many arguments for 'publish'. Expected 1 argument but got 2."]) expect(says({ ...draft, message })).toBeNull();
    expect(says({ code: "validation_error", message: "invalid", details: { issues: [{ field: "name", message: "too long" }] } })).toBeNull();
    expect(draftRefusal({ exitCode: 2, stderr: "Segmentation fault" })).toBeNull();
    expect(draftRefusal({ exitCode: 2, stderr: "" })).toBeNull();
  });
});

test("an earlier publish without a clear answer gets 30 seconds to land, a refused or held one none", async () => {
  await approved();
  const path = join(t.f.root, "clients/acme/ledger.jsonl");
  const now = Date.now() + 1000;
  const call = (over: Record<string, unknown>) => writeFileSync(path, `${[...ledger(), JSON.stringify({ ts: new Date(now).toISOString(), play: "acme/p-01", stage: "publish", mode: "twin", class: "gated", args: ["workflows", "publish", wf()], exitCode: 2, ...over })].join("\n")}\n`);
  call({});
  call({ exitCode: 1, heldPublish: "aar_1" });
  call({ exitCode: 5, play: "acme/other" });
  expect(earlierPublishes(t.f, loadPlay(t.f, ref), now)).toEqual({ held: ["aar_1"], waitMs: 0, running: false });
  call({ exitCode: 5 });
  expect(earlierPublishes(t.f, loadPlay(t.f, ref), now + 10_000).waitMs).toBe(20_000);
  expect(earlierPublishes(t.f, loadPlay(t.f, ref), now + 31_000).waitMs).toBe(0);
}, 60_000);
