import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { recheckAfterUpdate, recheckArgv } from "../src/cli/update.ts";
import { advance } from "../src/core/engine.ts";
import { inFlightReplans } from "../src/core/gate-replan.ts";
import { createPlay, listPlays, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { renderPlay } from "../src/herdr/watch.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { VERSION } from "../src/version.ts";
import { tempFactory, type TempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");

async function gateA(id = "p1") {
  t ??= tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  return ref;
}

const dropTriggers = (dir: string) => {
  const path = join(dir, "prereqs.json");
  const x = JSON.parse(readFileSync(path, "utf8"));
  delete x.triggers;
  writeFileSync(path, JSON.stringify(x));
};

function gw(...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { env: { ...process.env, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

test("every stage attempt records the gw it ran under, and a play recorded before that still loads", async () => {
  t = tempFactory({ gold: true });
  const ref = await gateA();
  const play = loadPlay(t.f, ref);
  expect(play.attempts.length).toBeGreaterThan(0);
  for (const a of play.attempts) expect(a.engine).toBe(VERSION);
  // A play from before: its attempts carry no engine (signed that way). It loads, verifies and keeps no engine.
  savePlay(t.f, { ...play, attempts: play.attempts.map(({ engine: _, ...a }) => a) });
  const raw = JSON.parse(readFileSync(join(playDir(t.f, ref), "state.json"), "utf8"));
  expect(raw.attempts.some((a: Record<string, unknown>) => "engine" in a)).toBe(false);
  expect(loadPlay(t.f, ref).attempts.every((a) => a.engine === undefined)).toBe(true);
});

test("the plan's attempt names the version it was planned under, ahead of the event log", async () => {
  t = tempFactory({ gold: true });
  const ref = await gateA();
  dropTriggers(playDir(t.f, ref));
  const p = loadPlay(t.f, ref);
  savePlay(t.f, { ...p, attempts: p.attempts.map((a) => (a.stage === "plan" ? { ...a, engine: "0.16.9" } : a)) });
  const [x] = inFlightReplans(t.f, listPlays(t.f));
  expect(x).toMatchObject({ ref: "acme/p1", where: "at Gate A", summary: "replan needed (planned under 0.16.9)" });
});

test("gw recheck lists only the plays this gw can't take forward, each with its command", async () => {
  t = tempFactory({ gold: true });
  await gateA("healthy");
  const old = await gateA("old");
  let r = gw("recheck");
  expect(r.code).toBe(0);
  expect(r.out).toContain(`Every play in flight passes gw ${VERSION}'s checks.`);

  dropTriggers(playDir(t.f, old));
  r = gw("recheck");
  expect(r.code).toBe(0);
  expect(r.out).toContain(`1 play in flight needs a replan under gw ${VERSION}:`);
  expect(r.out).toContain("acme/old  at Gate A · replan needed");
  expect(r.out).toContain("triggers is missing");
  expect(r.out).toContain(`gw reject acme/old --gate A --to plan --comment "<your rulings for the replan>"`);
  expect(r.out).not.toContain("acme/healthy");

  const json = JSON.parse(gw("recheck", "--json").out);
  expect(json.version).toBe(VERSION);
  expect(json.plays).toHaveLength(1);
  expect(json.plays[0]).toMatchObject({ ref: "acme/old", where: "at Gate A", command: `gw reject acme/old --gate A --to plan --comment "<their rulings for the replan>"` });
}, 60_000);

test("a play past Gate A specced without pathNode is listed with the reopen that respecs it", async () => {
  t = tempFactory({ gold: true });
  const ref = await gateA();
  const p = loadPlay(t.f, ref);
  // Past Gate A, stopped where a later stage would refuse it.
  savePlay(t.f, { ...p, stage: "build", status: "blocked" });
  const path = join(playDir(t.f, ref), "contract.json");
  const c = JSON.parse(readFileSync(path, "utf8"));
  for (const a of c.assertions) delete a.pathNode;
  writeFileSync(path, JSON.stringify(c));
  const [x] = inFlightReplans(t.f, listPlays(t.f));
  expect(x).toMatchObject({ ref: "acme/p1", where: "blocked at Build", command: `gw reopen acme/p1 --gate A --comment "<why>"` });
  expect(x!.checks[0]).toContain("pathNode");
});

test("gw update re-checks the plays on the newly installed code, and a failed re-check never fails the update", () => {
  t = tempFactory();
  process.env.GW_HOME = t.f.root;
  const calls: string[][] = [];
  const logs: string[] = [];
  const err = console.error;
  console.error = (m: string) => logs.push(m);
  try {
    recheckAfterUpdate("/opt/gw-new", (cmd, args) => (calls.push([cmd, ...args]), { status: 0 }));
    expect(calls).toEqual([recheckArgv("/opt/gw-new")]);
    expect(calls[0]).toContain("/opt/gw-new/src/cli/main.ts");
    expect(calls[0]!.at(-1)).toBe("recheck");
    expect(calls[0]).toContain("--no-env-file");
    expect(logs).toEqual([]);
    recheckAfterUpdate("/opt/gw-new", () => ({ status: 1 }));
    expect(logs.join("\n")).toContain("couldn't re-check the plays in flight (exit 1); run gw recheck");
  } finally {
    console.error = err;
    delete process.env.GW_HOME;
  }
});

test("the Herdr viewer says replan needed for a gate its approval would refuse", async () => {
  t = tempFactory({ gold: true });
  const ref = await gateA();
  expect(renderPlay(t.f, loadPlay(t.f, ref), { color: false, width: 120 })).toContain("review and decide");
  dropTriggers(playDir(t.f, ref));
  const view = renderPlay(t.f, loadPlay(t.f, ref), { color: false, width: 120 });
  expect(view).toContain("at Gate A · replan needed");
  expect(view).not.toContain("review and decide");
});
