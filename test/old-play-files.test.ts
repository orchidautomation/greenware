/**
 * A play an earlier gw made has no list of its files in its state (ORCHID-753), as v0.20.1 left them. When one of its
 * files is gone, gw names it with a command that works the first time, whoever sends the play back; and what it can't
 * know, that a golive.md was there, it says at Gate A.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { decideGate, reopenGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { StageContext } from "../src/runner/types.ts";
import { tempFactory } from "./helpers.ts";

setDefaultTimeout(120_000);

const ref: PlayRef = { client: "acme", id: "p-01" };
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const work = mkdtempSync(join(tmpdir(), "gw-old-play-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

/** Plan leaves a golive.md, which changes nothing: nothing changes at go-live. */
class WithGoLive extends ScriptedRunner {
  override async runStage(ctx: StageContext) {
    const done = await super.runStage(ctx);
    if (done.ok && ctx.stage === "plan") writeFileSync(join(ctx.dir, "golive.md"), "none\n");
    return done;
  }
}
const runner = () => new WithGoLive("lookalikes");

const approve = (f: Factory, gate: "A" | "B", report?: (line: string) => void) =>
  decideGate(f, ref, { gate, decision: "approved", by: "sam", report, ...(gate === "B" ? { acceptUnverified: "The twin has no holdout data", ackNoStandards: true } : {}) });

type Stop = "gate_a" | "a_approved" | "gate_b";
beforeAll(async () => {
  const t = tempFactory({ gold: true });
  try {
    const f = t.f;
    createPlay(f, "acme", "lookalikes off the last 45 days of closed-won", { id: "p-01" });
    const keep = (stop: Stop) => cpSync(f.root, join(work, stop), { recursive: true });
    await advance(f, ref, { runner: runner() });
    acceptAllDefaults(f, ref);
    await advance(f, ref, { runner: runner() });
    keep("gate_a");
    approve(f, "A");
    keep("a_approved");
    await advance(f, ref, { runner: runner() });
    expect(loadPlay(f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
    keep("gate_b");
  } finally {
    t.cleanup();
  }
});

let n = 0;
/** The play at a stop as v0.20.1 has it, without `gone`. */
function oldPlay(stop: Stop, ...gone: string[]): Factory {
  const root = join(work, `case-${++n}`);
  cpSync(join(work, stop), root, { recursive: true });
  const f = loadFactory(root);
  const { made, ...rest } = loadPlay(f, ref);
  expect(made).toContain("requirements.json");
  savePlay(f, rest);
  expect(loadPlay(f, ref).made).toBeUndefined();
  for (const x of gone) rmSync(join(playDir(f, ref), x));
  return f;
}

/** Runs the first command in what gw said, as a person who copies it. It may end at the next gate (exit 3). */
function doAs(f: Factory, message: string): string {
  const command = /gw (?:retry|reject|reopen) acme\/p-01(?: --(?:gate|to|from) \w+)*(?: --comment "[^"]*")?/.exec(message)?.[0];
  if (!command) throw new Error(`no command in: ${message}`);
  const args = [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!).slice(1);
  const r = Bun.spawnSync(["bun", MAIN, ...args], { env: { ...process.env, GW_HOME: f.root, GW_NO_UPDATE_CHECK: "1", GW_RUNNER: "scripted", GW_CLAY: "twin" } });
  if (r.exitCode !== 0 && r.exitCode !== 3) throw new Error(`${command}\nended with ${r.exitCode}: ${r.stdout}${r.stderr}`);
  return command;
}

const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("it wasn't refused");
};

/** Goes on to the end; any stop on the way fails. */
async function toTheEnd(f: Factory): Promise<void> {
  for (let i = 0; i < 12; i++) {
    const play = loadPlay(f, ref);
    if (play.status === "done") return;
    if (play.status === "gate") approve(f, play.stage === "gate_a" ? "A" : "B");
    else if (["blocked", "manual"].includes(play.status)) throw new Error(`stopped at ${play.stage}: ${play.statusMessage}`);
    else await advance(f, ref, { runner: runner() });
  }
  throw new Error(`never ended: ${loadPlay(f, ref).stage} ${loadPlay(f, ref).status}`);
}

for (const [file, stop, gate, command] of [
  ["requirements.json", "gate_a", "A", "gw reject acme/p-01 --gate A --to research"],
  ["prereqs.json", "gate_a", "A", "gw reject acme/p-01 --gate A --to plan"],
  ["build.json", "gate_b", "B", "gw reject acme/p-01 --gate B --to build"],
  ["requirements.json", "gate_b", "B", "gw reject acme/p-01 --gate B --to plan"],
] as const) {
  test(`${file} gone at Gate ${gate}: the approval names it, and its command has it written again`, async () => {
    const f = oldPlay(stop, file);
    const said = refusal(() => approve(f, gate));
    expect(said).toContain(`${file} is missing from plays/acme/p-01/`);
    expect(doAs(f, said)).toStartWith(command);
    await advance(f, ref, { runner: runner() });
    expect(existsSync(join(playDir(f, ref), file))).toBe(true);
    await toTheEnd(f);
  });
}

test("build.json gone, and the person rejects or retries in their own words: Build runs, once", async () => {
  for (const back of [
    (f: Factory) => decideGate(f, ref, { gate: "B", decision: "rejected", by: "sam", comment: "Send at most 20 companies a day to each rep" }),
    (f: Factory) => {
      savePlay(f, { ...loadPlay(f, ref), stage: "verify", status: "blocked" });
      resetForRetry(f, ref, "build");
    },
  ]) {
    const f = oldPlay("gate_b", "build.json");
    back(f);
    expect(loadPlay(f, ref)).toMatchObject({ stage: "build", status: "ready" });
    await advance(f, ref, { runner: runner() });
    expect(loadPlay(f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  }
});

test("requirements.json gone, and the person sends the play back to Plan: it goes to Research, which writes it", async () => {
  const said: string[] = [];
  const rejected = oldPlay("gate_a", "requirements.json");
  decideGate(rejected, ref, { gate: "A", decision: "rejected", by: "sam", comment: "Send at most 20 companies a day to each rep", report: (x) => said.push(x) });
  const reopened = oldPlay("a_approved", "requirements.json");
  savePlay(reopened, { ...loadPlay(reopened, ref), status: "blocked" });
  reopenGate(reopened, ref, { gate: "A", by: "sam", comment: "Send at most 20 companies a day to each rep", report: (x) => said.push(x) });
  for (const f of [rejected, reopened]) {
    expect(loadPlay(f, ref)).toMatchObject({ stage: "research", status: "ready" });
    await advance(f, ref, { runner: runner() });
    expect(loadPlay(f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  }
  expect(said.filter((x) => x.startsWith("Back to Research, before Plan: requirements.json is missing here"))).toHaveLength(2);
});

test("golive.md isn't there at Gate A: gw says it can't tell whether the play had one, and the approval stands", async () => {
  const f = oldPlay("gate_a", "golive.md");
  const line = "golive.md (the changes Publish makes just before going live) isn't in plays/acme/p-01/. An earlier gw planned this play and kept no list of its files, so gw can't tell whether it had one. If another computer has it, copy it here first";
  expect(gateReviewLines(f, loadPlay(f, ref), "A").map((x) => x.text)).toContain(line);
  const said: string[] = [];
  approve(f, "A", (x) => said.push(x));
  expect(said).toContain(`Approved as it is here: ${line}`);
  await toTheEnd(f);
  // With the file, or once this gw keeps the list, there is nothing to say.
  expect(gateReviewLines(oldPlay("gate_a"), loadPlay(oldPlay("gate_a"), ref), "A").some((x) => x.text.startsWith("golive.md ("))).toBe(false);
});

test("a file of the approved plan gone after Gate A: the stop names it with a command that works", async () => {
  for (const file of ["requirements.json", "golive.md"]) {
    const f = oldPlay("a_approved", file);
    const stopped = await advance(f, ref, { runner: runner() });
    expect(stopped.status).toBe("blocked");
    expect(stopped.statusMessage).toContain(file);
    expect(stopped.statusMessage).not.toContain("changed since");
    // Once the file is back, a plain retry goes on.
    const again = oldPlay("a_approved", file);
    await advance(again, ref, { runner: runner() });
    writeFileSync(join(playDir(again, ref), file), readFileSync(join(work, "a_approved", "plays/acme/p-01", file)));
    resetForRetry(again, ref);
    await advance(again, ref, { runner: runner() });
    expect(loadPlay(again, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
    // Without it, the plan is written and approved again.
    const reopen = /gw reopen .*/.exec(stopped.statusMessage!)![0];
    expect(doAs(f, reopen)).toStartWith("gw reopen acme/p-01 --gate A");
    await advance(f, ref, { runner: runner() });
    await toTheEnd(f);
  }
});

test("golive.md gone after Gate A: gw show gives both ways, and only the retry once the file is back", async () => {
  const f = oldPlay("a_approved", "golive.md");
  await advance(f, ref, { runner: runner() });
  const next = () => nextStep(f, loadPlay(f, ref));
  const reopen = `gw reopen acme/p-01 --gate A --comment "approve again, golive.md isn't here"`;
  expect(next()).toMatchObject({ action: "reopen", command: reopen, alternatives: [{ command: "gw retry acme/p-01", reason: "only once golive.md is in plays/acme/p-01/, copied from the computer that has it" }] });
  const r = Bun.spawnSync(["bun", MAIN, "show", "acme/p-01"], { env: { ...process.env, GW_HOME: f.root, GW_NO_UPDATE_CHECK: "1", GW_RUNNER: "scripted", GW_CLAY: "twin" } });
  const shown = r.stdout.toString().replace(/\s+/g, " ");
  for (const x of ["gw reopen acme/p-01 --gate A", "or: gw retry acme/p-01", "copied from the computer that has it"]) expect(shown).toContain(x);
  writeFileSync(join(playDir(f, ref), "golive.md"), "none\n");
  expect(next()).toMatchObject({ command: "gw retry acme/p-01" });
  expect(doAs(f, "gw retry acme/p-01")).toBe("gw retry acme/p-01");
});
