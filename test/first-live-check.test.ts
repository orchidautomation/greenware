import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { outsideCallsPath } from "../src/clay/twin.ts";
import { advance } from "../src/core/engine.ts";
import { firstLiveCheck, neverRunForReal } from "../src/core/first-live-check.ts";
import { decideGate } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateBLines, gateBReport } from "../src/core/review.ts";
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
  expect(lines(ref).join("\n")).not.toContain("Never run for real");
  // Without the guard's record it is listed: missing or edited evidence only ever adds lines.
  const evidence = join(t.f.root, ".greenware", "test-guard", "twin", "acme", "gates.json");
  const kept = readFileSync(evidence, "utf8");
  rmSync(evidence);
  expect(neverRunForReal(t.f, ref).map((s) => s.name)).toEqual(["Suppression check"]);
  writeFileSync(evidence, kept);

  decideGate(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true });
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "document", status: "done" });
  expect(readFileSync(join(playDir(t.f, ref), "ops.md"), "utf8")).not.toContain("First live check");
  expect(existsSync(outsideCallsPath(t.f.root))).toBe(false);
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
    { name: "Create account task", why: "calls create-object, which can reach outside Clay" },
    { name: "Tell the team", why: "calls send-message-to-channel-botname, which can reach outside Clay" },
  ]);
  const at = lines(ref).findIndex((l) => l.startsWith("Never run for real"));
  expect(lines(ref).slice(at, at + 3)).toEqual([
    "Never run for real: 2 steps that can send or write outside Clay. Tests stop before them; after publishing, ops.md says how to try them on a few records first",
    '  "Create account task": calls create-object, which can reach outside Clay',
    '  "Tell the team": calls send-message-to-channel-botname, which can reach outside Clay',
  ]);
  const ops = firstLiveCheck(t.f, ref, "https://clay.example/wf_1", "gw clay --client acme workflows runs list wf_1");
  expect(ops).toContain("## First live check");
  expect(ops).toContain('- "Create account task": calls create-object');
  expect(ops).toContain("two or three records they choose by name");
  expect(ops).toContain("Open https://clay.example/wf_1");
});
