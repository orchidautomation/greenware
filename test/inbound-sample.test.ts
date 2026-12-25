/**
 * fixtures/plays/inbound-routing is a play real models planned, built and shipped: Clay's `def handler(context)` code
 * steps, a payload step that also raises errors, and a gate whose own rule says "off" until golive.md changes it. It runs
 * from idea to Document on the twin, as it is planned now and as plays already in flight were planned (ORCHID-739).
 */
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { draftFacts, draftWrites } from "../src/core/draft-reach.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { parseGoLive } from "../src/core/golive.ts";
import { ungatedWrites, withGoLive } from "../src/core/made-guard.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { declareReadOnly } from "../src/core/read-only-functions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { recordPersonTodoDone } from "../src/core/setup.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(120_000);
let t: TempFactory;
// The client the play was planned for has saved no audience, which is how the twin starts outside the tests.
const workspace = process.env.GW_TWIN_WORKSPACE;
beforeAll(() => void (process.env.GW_TWIN_WORKSPACE = "empty"));
afterAll(() => void (process.env.GW_TWIN_WORKSPACE = workspace));
afterEach(() => {
  delete process.env.GW_INBOUND_PLAN;
  t?.cleanup();
});

const scripted = new ScriptedRunner("inbound");
const SETTINGS = 'def handler(context):\n    return {"task_release": "live"}';
const read = (args: string[]): unknown => {
  const r = clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", mode: "twin" });
  return r.exitCode === 0 ? r.json : undefined;
};
const done = (ref: ReturnType<typeof createPlay>, values: Record<string, string>) => Object.entries(values).forEach(([key, value]) => recordPersonTodoDone(t.f, ref, key, { by: "dana", value }));

/** The sample from its idea to Gate B. */
async function toGateB() {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "Route demo requests to the right rep", { id: "inbound" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  expect(await advance(t.f, ref, { runner: scripted })).toMatchObject({ stage: "gate_a", status: "gate" });
  declareReadOnly(t.f, "acme", "t_suppress", { read, play: "inbound" });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "No labelled history" });
  done(ref, { "routing.fallback_owner": "005xx0000012345AAA", "salesforce.unmatched_account": "001xx0000012345AAA" });
  const play = await advance(t.f, ref, { runner: scripted, maxSteps: 20 });
  expect([play.stage, play.status, play.attempts.filter((a) => a.errors?.length && a.stage !== "build").flatMap((a) => a.errors)]).toEqual(["gate_b", "gate", []]);
  const graph = read(["workflows", "graph", "get", snapshotOf(t.f, ref)!.workflowId, "--mode", "full"]);
  const facts = draftFacts(t.f, ref, read);
  const { edits, errors } = parseGoLive(readFileSync(join(playDir(t.f, ref), "golive.md"), "utf8"));
  expect(errors).toEqual([]);
  return { ref, play, graph, facts, edits };
}

/** Held in a test; reached once golive.md's edits are in. */
function opensAtGoLive({ graph, facts, edits }: Awaited<ReturnType<typeof toGateB>>) {
  const names = (g: unknown) => draftWrites(g, null, facts).filter((w) => w.kind === "sends").map((w) => w.name);
  expect(names(graph)).toEqual([]);
  expect(ungatedWrites(graph, facts, false, edits)).toEqual([]);
  expect(names(withGoLive(graph, edits))).not.toEqual([]);
}

async function toDocument(ref: ReturnType<typeof createPlay>) {
  done(ref, Object.fromEntries(["audiences.customer_sync", "audiences.owner_fields", "form.sample", "gold.routing_truth", "salesforce.tenant", "form.webhook"].map((k) => [k, "done"])));
  decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no gold history", ackNoStandards: true });
  expect(await advance(t.f, ref, { runner: scripted, maxSteps: 20 })).toMatchObject({ stage: "document", status: "done" });
}
const builds = (play: { attempts: { stage: string; errors?: string[] }[] }) => play.attempts.filter((a) => a.stage === "build").map((a) => a.errors ?? []);

describe("the inbound-routing sample", () => {
  test("runs from idea to Document: its fixed value is in a step of its own, so Build passes the first time", async () => {
    const s = await toGateB();
    expect(builds(s.play)).toEqual([[]]);
    opensAtGoLive(s);
    expect(gateReviewLines(t.f, s.play, "B").map((l) => l.text).join("\n")).toContain("the draft builds the approved graph");
    await toDocument(s.ref);
  });

  test("a play in flight with the old layout: Build gets one message, does what it says alone, and the play finishes", async () => {
    process.env.GW_INBOUND_PLAN = "older";
    const s = await toGateB();
    const [first, second, ...more] = builds(s.play);
    expect(more).toEqual([]);
    expect(first).toEqual([expect.stringContaining('its task_release comes from "Build Task payload", a code step that does more than hold fixed values')]);
    expect(first![0]).toContain(`or a code step whose whole code is this:\n${SETTINGS}\n`);
    expect(second).toEqual([]);
    opensAtGoLive(s);
    // The rewiring is a recorded difference, so the person sees it.
    expect(gateReviewLines(t.f, s.play, "B").map((l) => l.text).join("\n")).toMatch(/2 recorded differences|node-added/);
    await toDocument(s.ref);
  });
});
