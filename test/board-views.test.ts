/**
 * The board and play views follow src/cli/OUTPUT-STYLE.md: on the twin at COLUMNS=80 (no TTY, so no color),
 * each leads with the answer, fits 80 columns, and ends with the exact next command.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFactory } from "../src/core/factory.ts";
import { loadPlay, savePlay, setStatus } from "../src/core/play.ts";

setDefaultTimeout(60_000);

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const TAM = "acme/a-tiered-tam-of-us-software-heavy-01";
// The validator error from the screenshot that wrapped across the board (ORCHID-271).
const ERROR = `plan.md "## Audiences": the net-new row "Find leads: …" needs a reason the CRM doesn't already hold it (Audiences → Search escalation)`;

let root = "";
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

function gw(...args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env, GW_HOME: root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", COLUMNS: "80" };
  for (const k of Object.keys(env)) if (k.startsWith("HERDR_")) delete env[k];
  delete env.NO_COLOR;
  const r = Bun.spawnSync(["bun", MAIN, ...args], { env, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

const lines = (out: string) => out.replace(/\n$/, "").split("\n");
/** Lines that may run past the width: a path (unbreakable) or a whole command (it must paste whole). */
const long = (l: string) => l.includes(root) || /^\s*(next: |change one: )?gw /.test(l);

function expectFits(out: string) {
  for (const l of lines(out)) if (!long(l)) expect(`${l.length} ${l}`).toMatch(/^([0-7]?\d|80) /);
}

/** A factory with the screenshot's play stopped `manual` at Plan, one play waiting on questions, one ready. */
function factory() {
  root = mkdtempSync(join(tmpdir(), "gw-views-"));
  gw("init", "--runner", "scripted", "--clay", "twin");
  gw("client", "add", "acme", "--workspace-id", "ws_demo");
  gw("idea", "acme", "tiered TAM of US software-heavy companies", "--id", "a-tiered-tam-of-us-software-heavy-01");
  gw("answer", TAM, "--defaults");
  gw("idea", "acme", "lookalikes off last 45 days of closed-won", "--id", "la-01");
  gw("idea", "acme", "route inbound demo requests", "--id", "route-01", "--no-run");
  // Plan failed validation twice: put the play there through the engine (state.json is signed).
  const f = loadFactory(root);
  const ref = { client: "acme", id: "a-tiered-tam-of-us-software-heavy-01" };
  const p = loadPlay(f, ref);
  const plan = [...p.attempts].reverse().find((a) => a.stage === "plan")!;
  const flawed = [1, 2].map((attempt) => ({ ...plan, attempt, outcome: "flawed" as const, errors: [ERROR] }));
  setStatus(f, savePlay(f, { ...p, stage: "plan", attempts: [...p.attempts, ...flawed] }), "manual", `Plan failed validation 2 times: ${ERROR}`);
}

test("gw status: a fitted board, the manual play first and its retry as the last line", () => {
  factory();
  const r = gw("status");
  expect(r.code).toBe(0);
  const out = lines(r.out);
  expect(out[0]).toMatch(/^PLAY +STAGES +STATUS$/);
  expect(out[1]).toMatch(/^acme\/a-tiered-ta…ftware-heavy-01 +✓✓✓✓✗·+ +manual · Plan failed validation$/);
  expect(r.out).toContain("waiting on you · 2 questions");
  expect(r.out).not.toContain("Audiences → Search escalation"); // the full reason is in gw show
  expectFits(r.out);
  for (const l of out) expect(l.length).toBeLessThanOrEqual(80);
  expect(out.at(-1)).toBe(`next: gw retry ${TAM}`); // the hint is dropped: it would pass 80 columns
  expect(r.out).toContain("next: gw questions acme/la-01   # answer its questions");
  expect(r.out).toContain("next: gw run acme/route-01 --detach");
});

test("gw show on a manual play: plain words first, the validator text in the detail block, next: last", () => {
  factory();
  const r = gw("show", TAM);
  expect(r.code).toBe(0); // reads are read-only: 0
  const out = lines(r.out);
  expect(out[0]).toBe(`${TAM} needs you: Plan failed validation`);
  expect(out).toContain("stage:     Plan · manual");
  const detail = r.out.slice(r.out.indexOf("\ndetail:\n"));
  expect(detail.replace(/\n +/g, " ")).toContain(`error: ${ERROR}`);
  expect(r.out.indexOf(ERROR.slice(0, 30))).toBeGreaterThan(r.out.indexOf("\ndetail:\n"));
  expectFits(r.out);
  expect(out.at(-1)).toBe(`next: gw retry ${TAM}`); // the hint is dropped: it would pass 80 columns
});

test("gw questions: how many wait on you, each question wrapped, and the answer command last", () => {
  factory();
  const r = gw("questions", "acme/la-01");
  const out = lines(r.out);
  expect(out[0]).toBe("acme/la-01: 2 questions waiting on you (Clarify round 1)");
  expect(r.out).toContain("Q1 [P0, open] ");
  expect(r.out).toContain("    why:     ");
  expectFits(r.out);
  expect(out.at(-2)).toBe("  or take every default: gw answer acme/la-01 --defaults");
  expect(out.at(-1)).toBe('next: gw answer acme/la-01 Q1 "<your answer>"   # then answer the rest');
  expect(lines(gw("questions", "acme/route-01").out)).toEqual(["No questions yet for acme/route-01.", "next: gw run acme/route-01 --detach   # starts it in the background"]);
});

test("gw logs: a fitted line per event, and an error's full text wrapped under it", () => {
  factory();
  const r = gw("logs", TAM, "--errors");
  expect(r.code).toBe(0);
  expect(r.out).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d plan +status\.changed +gate → manual: Plan failed/m);
  expect(r.out.replace(/\n +/g, " ")).toContain(`Plan failed validation 2 times: ${ERROR}`);
  for (const l of lines(r.out)) expect(l.length).toBeLessThanOrEqual(80);
  for (const l of lines(gw("logs", TAM).out)) expect(l.length).toBeLessThanOrEqual(80);
});

test("an empty board says so and how to start", () => {
  root = mkdtempSync(join(tmpdir(), "gw-views-"));
  gw("init", "--runner", "scripted", "--clay", "twin");
  expect(lines(gw("status").out)).toEqual(["No plays yet.", "next: gw client add <id> --domain <company.com>   # add a client first"]);
  gw("client", "add", "acme", "--workspace-id", "ws_demo");
  expect(lines(gw("status").out)).toEqual(["No plays yet.", 'next: gw idea acme "<raw idea>"   # starts a play from an idea']);
  expect(lines(gw("status", "acme").out)).toEqual(["No plays for acme yet.", 'next: gw idea acme "<raw idea>"   # starts a play from an idea']);
});
