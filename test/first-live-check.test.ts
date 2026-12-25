import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin, outsideCallsPath } from "../src/clay/twin.ts";
import { advance } from "../src/core/engine.ts";
import { firstLiveCheck, neverRunForReal } from "../src/core/first-live-check.ts";
import { decideGate } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { recordJudged } from "../src/core/test-guard.ts";
import { verifyRunEvidence } from "../src/core/verify-evidence.ts";
import { gateBLines, gateBReport, gateReviewLines } from "../src/core/review.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** What no test ran for real, at Gate B and in ops.md (ORCHID-752), on the sample play from idea to Document. */
// A whole play, from idea to Document: about 40 seconds on a free machine.
setDefaultTimeout(180_000);

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");
type Play = { client: string; id: string };

async function gateB(): Promise<Play> {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "gates" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref).stage).toBe("gate_b");
  return ref;
}
const report = (ref: Play) => gateBReport(t.f, loadPlay(t.f, ref));
const lines = (ref: Play) => gateBLines(report(ref)).map((l) => l.text);
/** The draft Build recorded, with these steps added to it, signed again by the engine. */
function withSteps(ref: Play, steps: Record<string, object>) {
  const path = join(playDir(t.f, ref), "snapshot.json");
  const { mac: _mac, ...snap } = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify(signRecord(t.f.root, { ...snap, draftNodes: { ...snap.draftNodes, ...steps } })));
}

test("the sample play tests end to end, its suppression function included, and goes from idea to Document with nothing left to try", async () => {
  const ref = await gateB();
  // Verify's runs read the function's columns, so it is known to stay inside Clay.
  expect(neverRunForReal(t.f, ref)).toEqual([]);
  expect(lines(ref).join("\n")).not.toContain("Not proven by a test");
  // Without the guard's record it is listed: missing or edited evidence only ever adds lines.
  const evidence = join(t.f.root, ".greenware", "test-guard", "twin", "acme", "gates.json");
  const kept = readFileSync(evidence, "utf8");
  rmSync(evidence);
  expect(neverRunForReal(t.f, ref).map((s) => s.name)).toEqual(["Suppression check"]);
  // A save to Audiences that a test was allowed to run stays on the list until a run Verify cites shows that it ran.
  const [, step] = Object.entries(snapshotOf(t.f, ref)!.draftNodes!).find(([, n]) => n.name === "Suppression check")!;
  recordJudged(t.f, ref, "twin", [], {}, { [step.hash]: "writes to Audiences" });
  expect(neverRunForReal(t.f, ref)).toEqual([expect.objectContaining({ name: "Suppression check", why: "writes to Audiences, and no test has run it yet" })]);
  await verifyRunEvidence(t.f, loadPlay(t.f, ref));
  expect(neverRunForReal(t.f, ref)).toEqual([]);
  writeFileSync(evidence, kept);

  decideGate(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true });
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "document", status: "done" });
  expect(readFileSync(join(playDir(t.f, ref), "ops.md"), "utf8")).not.toContain("First live check");
  expect(existsSync(outsideCallsPath(t.f.root))).toBe(false);
});

test("an agent that first shows up in Build, and that Clay doesn't show: Gate A can't ask, nothing stops, and Gate B says why and how", async () => {
  t = tempFactory({ gold: true });
  const runner: Runner = { name: "scripted", runStage: async (ctx: StageContext) => {
    const r = await scripted.runStage(ctx);
    if (ctx.stage !== "build") return r;
    // Behind a switch that is off, so the rest of the draft still tests whole. (Build refuses a run_mode check here: nothing opens it.)
    const file = join(ctx.dir, "build.json");
    const b = JSON.parse(readFileSync(file, "utf8"));
    const add = (name: string, spec: object, from: string, edge: object = {}) => {
      const made = new ClayTwin(t.f.root).exec(["workflows", "nodes", "create", b.workflowId, "--input", JSON.stringify({ name, ...spec, incomingEdges: [{ sourceNode: from, ...edge }] })], t.f.root)!;
      if (made.exitCode !== 0) throw new Error(made.stderr);
      const id = JSON.parse(made.stdout).nodeId as string;
      b.nodes.push({ id, name, nodeType: (spec as { nodeType: string }).nodeType });
      b.planDeltas.push({ kind: "node-added", node: name, reason: "the test adds it" });
      return id;
    };
    const mode = add("Partner settings", { nodeType: "merge", mergeInputMappingConfig: { partners: { type: "static", value: "off" } } }, b.nodes[0].id);
    const check = add("Check partners?", { nodeType: "conditional", conditionalMode: "rules", inputSchema: { type: "object", properties: { partners: { type: "string", sourceNodeId: mode, sourcePath: "$.partners" } } }, rulesConditionalConfig: { rules: [{ id: "live", name: "live", condition: { type: "BinOp", dataPath: ["partners"], operator: "Equal", value: "on" } }] } }, mode);
    add("Partner check", { nodeType: "agent", agentClaygentId: "c_partner", agentPrompt: "Is this company a partner?" }, check, { ruleId: "live" });
    add("Partner skipped", { nodeType: "code", code: "def handler(context):\n    return {}\n" }, check, { isDefaultRoute: true });
    writeFileSync(file, JSON.stringify(b));
    return r;
  } };
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "late" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  expect(gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text).join("\n")).not.toContain("c_partner");
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
  const why = "is an agent (c_partner) whose tools Clay didn't show, so it counts as a write. If it only reads, say so with gw client read-only acme c_partner --play late";
  expect(report(ref).neverRun).toEqual([{ id: expect.any(String), name: "Partner check", why }]);
  // The switch isn't one golive.md turns.
  expect(lines(ref)).toContain(`  "Partner check": ${why}. Nothing turns it on at go-live, so it won't act on real people`);
});

test("Gate B lists each step no test ran for real, one line each in the order they run, and ops.md says how a person tries them", async () => {
  const ref = await gateB();
  const slack = "clay_action:ad402586-6ea0-418c-8f42-3eae964728e9/send-message-to-channel-botname";
  withSteps(ref, {
    nd_tell: { name: "Tell the team", hash: "h2", nodeType: "tool", tools: [slack], from: ["nd_task"] },
    nd_task: { name: "Create account task", hash: "h1", nodeType: "tool", tools: ["clay_action:d0c0a70d-7c1e-40de-b214-9d8d82672770/create-object"], from: [] },
    nd_code: { name: "Tidy", hash: "h3", nodeType: "code", tools: [], from: ["nd_tell"] },
  });
  expect(report(ref).neverRun).toEqual([
    { id: "nd_task", name: "Create account task", why: "calls create-object, which can reach outside Clay" },
    { id: "nd_tell", name: "Tell the team", why: "calls send-message-to-channel-botname, which can reach outside Clay" },
  ]);
  // They stand in Build's record only, not in the simulated draft, so what becomes of them once live can't be read.
  const unread = ". Greenware couldn't read whether it runs once live, so count on it acting on real people";
  const at = lines(ref).findIndex((l) => l.startsWith("Not proven by a test"));
  expect(lines(ref).slice(at, at + 3)).toEqual([
    "Not proven by a test: 2 steps that send or write, or that Greenware can't judge. Check each before you approve; after publishing, ops.md says how to try what never ran on a few records first:",
    `  "Create account task": calls create-object, which can reach outside Clay${unread}`,
    `  "Tell the team": calls send-message-to-channel-botname, which can reach outside Clay${unread}`,
  ]);
  const ops = firstLiveCheck(t.f, ref, "https://clay.example/wf_1", "gw clay --client acme workflows runs list wf_1");
  expect(ops).toContain("## First live check");
  expect(ops).toContain('- "Create account task": calls create-object');
  expect(ops).toContain("two or three records they choose by name");
  expect(ops).toContain("Open https://clay.example/wf_1");
});
