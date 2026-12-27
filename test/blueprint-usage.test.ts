import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { blueprintUsage, planDeviation } from "../src/core/blueprint-usage.ts";
import { blueprintHash, factoryBlueprintsDir, PACKAGE_BLUEPRINTS_DIR } from "../src/core/blueprints.ts";
import { advance } from "../src/core/engine.ts";
import { addClient } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, savePlay, setStatus } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideShown, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const IDEA = "lookalikes off last 45 days of closed-won, routed to AEs";
const runner = new ScriptedRunner("lookalikes");

let t: TempFactory;
afterEach(() => t?.cleanup());

function gw(...args: string[]): { code: number; out: string; err: string } {
  return gwWith({}, ...args);
}

/** At an 80-column terminal width (piped, so no color). */
const gw80 = (...args: string[]) => gwWith({ COLUMNS: "80" }, ...args);

function gwWith(extra: Record<string, string>, ...args: string[]): { code: number; out: string; err: string } {
  const env: Record<string, string | undefined> = { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", ...extra };
  for (const k of ["HERDR_ENV", "HERDR_BIN_PATH", "HERDR_SOCKET_PATH", "HERDR_PANE_ID", "HERDR_WORKSPACE_ID", "HERDR_TAB_ID"]) delete env[k];
  const r = Bun.spawnSync(["bun", MAIN, ...args], { env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function factoryLookalikes(body: string): void {
  const dir = join(factoryBlueprintsDir(t.f.root), "lookalikes");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "blueprint.md"), body);
}

test("Decompose records the matched blueprint's source and content hash on the play", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", IDEA, { id: "p1" });
  const play = await advance(t.f, ref, { runner, maxSteps: 1 });
  expect(play.blueprint).toBe("lookalikes");
  // Independent of the snapshot: the shipped folder itself hashes to what was recorded.
  expect(play.blueprintVersion).toEqual({ source: "package", hash: blueprintHash(join(PACKAGE_BLUEPRINTS_DIR, "lookalikes")) });
  expect(play.blueprintVersion!.hash).toMatch(/^[0-9a-f]{12}$/);
});

test("editing a factory blueprint changes the hash recorded on new plays only", async () => {
  t = tempFactory();
  factoryLookalikes("# Blueprint: our lookalikes (`lookalikes`)\n\nVersion one.\n");
  const first = await advance(t.f, createPlay(t.f, "acme", IDEA, { id: "p1" }), { runner, maxSteps: 1 });
  expect(first.blueprintVersion?.source).toBe("factory");
  const v1 = first.blueprintVersion!.hash;

  factoryLookalikes("# Blueprint: our lookalikes (`lookalikes`)\n\nVersion two: cap at 25 per seed.\n");
  const second = await advance(t.f, createPlay(t.f, "acme", IDEA, { id: "p2" }), { runner, maxSteps: 1 });
  expect(second.blueprintVersion).toEqual({ source: "factory", hash: blueprintHash(join(factoryBlueprintsDir(t.f.root), "lookalikes")) });
  expect(second.blueprintVersion!.hash).not.toBe(v1);

  // The first play keeps the version it used, even after its next stage rebuilds its context snapshot.
  const later = await advance(t.f, first, { runner, maxSteps: 1 });
  expect(later.stage).toBe("clarify");
  expect(later.attempts.some((a) => a.stage === "clarify")).toBe(true);
  expect(loadPlay(t.f, first).blueprintVersion?.hash).toBe(v1);

  const usage = blueprintUsage(t.f, "lookalikes");
  expect(usage.map((u) => [u.play, u.version?.hash, u.current])).toEqual([
    ["acme/p1", v1, false],
    ["acme/p2", second.blueprintVersion!.hash, true],
  ]);
});

test("twin plays for two clients on one blueprint both show in gw blueprint show, with outcomes, stopping stages and plan deviations", async () => {
  t = tempFactory();
  addClient(t.f, { id: "globex", name: "Globex", clayWorkspaceId: "ws_demo2" });

  // acme: all the way through Gate B and publish.
  const done = createPlay(t.f, "acme", IDEA, { id: "lookalikes-01" });
  await advance(t.f, done, { runner });
  acceptAllDefaults(t.f, done);
  await advance(t.f, done, { runner });
  decideGate(t.f, done, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" });
  await advance(t.f, done, { runner });
  decideShown(t.f, done, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  await advance(t.f, done, { runner });
  expect(loadPlay(t.f, done).status).toBe("done");

  // globex: to Gate A, then stopped for a person at Verify (as a spent build-loop budget leaves it).
  const stuck = createPlay(t.f, "globex", IDEA, { id: "lookalikes-02" });
  await advance(t.f, stuck, { runner });
  acceptAllDefaults(t.f, stuck);
  await advance(t.f, stuck, { runner });
  setStatus(t.f, savePlay(t.f, { ...loadPlay(t.f, stuck), stage: "verify" }), "manual", "3 build loops without passing verify");

  // A play on another blueprint is not listed.
  const other = createPlay(t.f, "acme", "something else", { id: "other" });
  savePlay(t.f, { ...loadPlay(t.f, other), blueprint: null });

  const json = gw("blueprint", "show", "lookalikes", "--json");
  expect(json.code).toBe(0);
  const out = JSON.parse(json.out) as { id: string; blueprint: { source: string; hash: string }; plays: Array<Record<string, unknown>> };
  expect(out.blueprint).toMatchObject({ source: "package", hash: blueprintHash(join(PACKAGE_BLUEPRINTS_DIR, "lookalikes")) });
  expect(out.plays.map((p) => [p.play, p.client, p.outcome, p.stage, p.gateBApproved])).toEqual([
    ["acme/lookalikes-01", "acme", "done", "document", true],
    ["globex/lookalikes-02", "globex", "manual", "verify", false],
  ]);
  // The fixture plan's `## Blueprint` line.
  for (const p of out.plays) expect(p.deviation).toBe("`lookalikes`, no deviations. Competitor variant off.");
  for (const p of out.plays) expect(p.version).toEqual(out.blueprint && { source: "package", hash: out.blueprint.hash });

  const text = gw("blueprint", "show", "lookalikes");
  expect(text.code).toBe(0);
  expect(text.out).toMatch(/^lookalikes: closed-won lookalikes \(package@[0-9a-f]{12}\)$/m);
  expect(text.out).toMatch(/^acme\/lookalikes-01 +package@[0-9a-f]{12} +done +\d{4}-\d{2}-\d{2}$/m);
  expect(text.out).toMatch(/^globex\/lookalikes-02 +package@[0-9a-f]{12} +manual at verify +\d{4}-\d{2}-\d{2}$/m);
  expect(text.out).toContain("\n  plan: `lookalikes`, no deviations. Competitor variant off.\n");
  expect(text.out.trimEnd().split("\n").at(-1)).toMatch(/^next: gw show (acme\/lookalikes-01|globex\/lookalikes-02)$/);
  const narrow = gw80("blueprint", "show", "lookalikes").out;
  expect(narrow.split("\n").filter((l) => l.length > 80)).toEqual([]);

  // gw blueprints gains the usage count.
  expect(gw("blueprints").out).toMatch(/^lookalikes\s+shipped\s+2 plays\s+closed-won lookalikes$/m);
  const listed = gw80("blueprints").out.trimEnd().split("\n");
  expect(listed[0]).toMatch(/^\d+ blueprints Decompose can match \(\d+ shipped, 0 your own\)$/);
  expect(listed.filter((l) => l.length > 80)).toEqual([]);
  expect(listed.at(-1)).toBe("next: gw blueprint show lookalikes   # the plays that used it");
  const list = JSON.parse(gw("blueprints", "--json").out) as { blueprints: Array<{ id: string; uses: number }> };
  expect(list.blueprints.find((b) => b.id === "lookalikes")?.uses).toBe(2);
});

test("a play recorded before versions shows 'version unknown', never a made-up hash; an unknown id is a usage error", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", IDEA, { id: "old" });
  setStatus(t.f, savePlay(t.f, { ...loadPlay(t.f, ref), blueprint: "lookalikes", stage: "build" }), "stopped", "Stopped by a person");
  const [use] = blueprintUsage(t.f, "lookalikes");
  expect(use).toMatchObject({ play: "acme/old", version: null, current: null, outcome: "abandoned", stage: "build", deviation: null });
  expect(gw("blueprint", "show", "lookalikes").out).toMatch(/^acme\/old +version unknown +abandoned at build +/m);

  const bad = gw("blueprint", "show", "lookalike");
  expect(bad.code).not.toBe(0);
  expect(bad.err).toContain('No blueprint "lookalike"');
  expect(bad.err).toContain("gw blueprint show lookalikes");
  expect(bad.err.trimEnd().split("\n").at(-2)).toBe("next: gw blueprints");
  expect(bad.err.trimEnd().split("\n").at(-1)).toStartWith("docs: https://docs.greenware.sh/reference/troubleshooting");
  expect(gw("blueprint", "nope").err).toContain('Unknown blueprint subcommand "nope"');
});

test("planDeviation reads the first line of plan.md's ## Blueprint section only", () => {
  t = tempFactory();
  const dir = playDir(t.f, createPlay(t.f, "acme", IDEA, { id: "p" }));
  expect(planDeviation(dir)).toBeNull();
  writeFileSync(join(dir, "plan.md"), "# Plan\n\n## Blueprint\n\n`lookalikes`, deviates: no competitor exclusion.\nMore detail.\n\n## Audiences\nx\n");
  expect(planDeviation(dir)).toBe("`lookalikes`, deviates: no competitor exclusion.");
  writeFileSync(join(dir, "plan.md"), "# Plan\n\n## Blueprint\n\n## Audiences\nx\n");
  expect(planDeviation(dir)).toBeNull();
});

test("seeding a factory copy of a shipped blueprint is not reported as an edit", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", IDEA, { id: "p1" });
  const play = await advance(t.f, ref, { runner, maxSteps: 1 });
  expect(play.blueprintVersion?.source).toBe("package");
  // The agency seeds its own copy: same text, now kept in the factory.
  const shipped = readFileSync(join(PACKAGE_BLUEPRINTS_DIR, "lookalikes", "blueprint.md"), "utf8");
  factoryLookalikes(shipped);
  expect(gw("blueprint", "show", "lookalikes").out).toContain("acme/p1  package@" + play.blueprintVersion!.hash + " (same text, now the factory's copy)");

  // Editing the factory copy is an edit.
  factoryLookalikes(`${shipped}\nCap at 25 per seed.\n`);
  expect(gw("blueprint", "show", "lookalikes").out).toContain("package@" + play.blueprintVersion!.hash + " (since edited)");
});
