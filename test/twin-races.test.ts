import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownedResources } from "../src/clay/actions.ts";
import { clayx } from "../src/clay/clayx.ts";
import { loadResources } from "../src/clay/resources.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { gateReview } from "../src/core/gates.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { loadSetup } from "../src/core/setup.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideRead as decideGate, type TempFactory, tempFactory } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

/**
 * Regression tests for the races and ambiguous failures the GREE-12..17 reviews found, built on the twin's
 * failure injection and cross-process store. Where the engine fix belongs to a workstream that has not landed,
 * the test is test.todo with the workstream id: it runs, and fails, with `bun test --todo`. Turn it into a test
 * when its workstream lands.
 */

let t: TempFactory;
afterEach(() => t?.cleanup());

const FIELD = "[GREENWARE] Play Outcome";

async function atGateA(id: string, fields: string[] = [FIELD]) {
  const ref = createPlay(t.f, "acme", "lookalikes", { id });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  writeFileSync(join(playDir(t.f, ref), "prereqs.json"), JSON.stringify({
    triggers: [{ name: "closed-won", need: "sweep", type: "audience_scheduled", recordOrigin: "record" }],
    fields: fields.map((name) => ({ entityType: "people", name, dataType: "text", purpose: "ledger" })),
    audiences: [], records: [], external: [], risks: [],
  }));
  // The hand-written prereqs.json declares no output audience, so the plan drops it too (Gate A re-runs the Plan validator).
  const plan = join(playDir(t.f, ref), "plan.md");
  writeFileSync(plan, readFileSync(plan, "utf8").replace(/^\| output \|.*\n/m, ""));
  return ref;
}

const twinFields = () => (JSON.parse(readFileSync(join(t.f.root, ".greenware", "twin", "state.json"), "utf8")) as { fields: Array<{ name: string } | null> }).fields.flatMap((f) => (f ? [f.name] : []));

// GREE-13 #1: Gate A decisions took no lease, so two approvals at once both ran setup (fixed by M2's play lease).
test("two gw approve calls at once run Gate A setup once (GREE-13 #1)", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGateA("lookalikes-01");
  gateReview(t.f, ref, "A");
  injectFault(t.f.root, { command: "audiences fields list", kind: "delay", delayMs: 400, times: 6 });
  const startAt = Date.now() + 1500;
  const spawn = (delay: number) => Bun.spawn([process.execPath, join(import.meta.dir, "twin-workers", "approve.ts"), t.f.root, ref.id, String(startAt + delay)], { stdout: "pipe", stderr: "inherit", env: { ...process.env } });
  const procs = [spawn(0), spawn(150)];
  const out = await Promise.all(procs.map(async (p) => (await new Response(p.stdout).text()).trim()));
  expect(out.filter((line) => line === "approved")).toHaveLength(1);
  expect(out.find((line) => line.startsWith("failed"))).toMatch(/being run by|busy/i);
  expect(twinFields().filter((name) => name.startsWith(FIELD))).toEqual([FIELD]);
});

// GREE-15 #8: resources.json is read, modified and written with no lock.
test("M9: concurrent addResource calls from several plays keep every entry (GREE-15 #8)", async () => {
  t = tempFactory();
  const startAt = Date.now() + 1500;
  const plays = ["a", "b", "c", "d"];
  const procs = plays.map((who) => Bun.spawn([process.execPath, join(import.meta.dir, "twin-workers", "resources.ts"), t.f.root, who, String(startAt)], { stdout: "inherit", stderr: "inherit" }));
  await Promise.all(procs.map((p) => p.exited));
  const kept = loadResources(t.f, loadClient(t.f, "acme"));
  expect(kept).toHaveLength(plays.length * 25);
});

// GREE-13 #16: Clay committed the create but answered exit 1, so the retry reuses the field and never records it.
test("M9: a field Clay committed before failing is registered when Gate A retries (GREE-13 #16)", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGateA("lookalikes-01");
  injectFault(t.f.root, { command: "audiences fields create", kind: "error", commit: true });
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow();
  expect(twinFields()).toEqual([FIELD]);
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  const id = loadSetup(t.f, ref)!.fields[FIELD]!;
  expect(twinFields()).toEqual([FIELD]);
  expect(loadResources(t.f, loadClient(t.f, "acme")).map((r) => r.id)).toContain(id);
  expect(ownedResources(t.f, ref).map((r) => r.resource.id)).toContain(id);
});

// GREE-16 #7: a create that times out (exit 81) may have committed; the retry makes a second one nobody tracks.
test("M9: a create that timed out is adopted on retry, so the play owns every workflow Clay holds (GREE-16 #7)", () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "Orphan probe");
  const call = (args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), play, stage: "build", mode: "twin" });
  injectFault(t.f.root, { command: "workflows create", kind: "timeout" });
  expect(call(["workflows", "create", "--name", "probe"]).exitCode).toBe(81);
  const retried = call(["workflows", "create", "--name", "probe"]);
  expect(retried.exitCode).toBe(0);
  const held = (call(["workflows", "list"]).json as { data: Array<{ id: string }> }).data.map((w) => w.id);
  expect(held).toHaveLength(1);
  expect(ownedResources(t.f, play).map((r) => r.resource.id)).toEqual(held);
});
