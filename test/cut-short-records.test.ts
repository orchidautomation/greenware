/**
 * A record gw keeps for a play that is cut short (a full disk, a bad merge) stops the play with a sentence that is true
 * and a command that works, and a damaged approval never counts as one (ORCHID-795).
 */
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctor } from "../src/cli/doctor.ts";
import { soundStep } from "../src/cli/views.ts";
import { loadResources } from "../src/clay/resources.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { loadClient, PACKAGE_ROOT } from "../src/core/factory.ts";
import { isGateApproved, reopenGate } from "../src/core/gates.ts";
import { playDamage } from "../src/core/inbox.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents, savePlay, setStatus } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { loadPrereqs, loadSetup } from "../src/core/setup.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideRead as decideGate, decideShown, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

const ref: PlayRef = { client: "acme", id: "la-01" };
const runner = new ScriptedRunner("lookalikes");
let t: TempFactory;
const saved: Record<string, string> = {};
/** Keep the factory as it is now, to start tests from. */
const keep = (name: string) => cpSync(t.f.root, (saved[name] = mkdtempSync(join(tmpdir(), "gw-test-cut-"))), { recursive: true });
const from = (name: string) => {
  t = tempFactory({ gold: true });
  rmSync(t.f.root, { recursive: true, force: true });
  cpSync(saved[name]!, t.f.root, { recursive: true });
};
const at = (name: string) => join(playDir(t.f, ref), name);
/** Leave the first half of a file, as a write the disk stopped does. */
const cut = (path: string) => writeFileSync(path, readFileSync(path, "utf8").slice(0, Math.floor(readFileSync(path, "utf8").length / 2)));
const step = () => nextStep(t.f, loadPlay(t.f, ref));

beforeAll(async () => {
  t = tempFactory({ gold: true });
  createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: ref.id });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  keep("gateA");
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  keep("approved");
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  keep("gateB");
  t.cleanup();
});
const home = process.env.GW_HOME;
afterEach(() => {
  if (home === undefined) delete process.env.GW_HOME;
  else process.env.GW_HOME = home;
  t?.cleanup();
});
afterAll(() => {
  for (const dir of Object.values(saved)) rmSync(dir, { recursive: true, force: true });
});

/** What stands in Clay and in gw's list of it, to show that nothing was made. */
const madeNow = () => loadResources(t.f, loadClient(t.f, "acme")).map((r) => r.id);

test("a cut-short setup.json before Build: nothing runs, retry is the step, and the restored file takes the play on", async () => {
  from("approved");
  const whole = readFileSync(at("setup.json"), "utf8");
  const made = madeNow();
  cut(at("setup.json"));
  expect(() => loadSetup(t.f, ref)).toThrow(/setup\.json isn't valid JSON.*gw can't know any more which signals acme\/la-01 already has in Clay, or which of its to-dos are done\. Nothing is approved or created until that is settled\. Restore it from git$/);
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  const play = await advance(t.f, ref, { runner, maxSteps: 1 });
  expect(play.status).toBe("blocked");
  expect(play.statusMessage).toContain("Restore it from git, then gw retry acme/la-01.");
  expect(step()).toMatchObject({ action: "retry", needsHuman: true, command: "gw retry acme/la-01" });
  expect(step().reason).toContain("a person first looks in Clay for the signals this play already has");
  expect(madeNow()).toEqual(made);

  writeFileSync(at("setup.json"), whole);
  resetForRetry(t.f, ref);
  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
});

test("a cut-short setup.json with no copy: gw show shows the play and names the file, and the written steps take it back through Gate A (ORCHID-787)", async () => {
  from("approved");
  cut(at("setup.json"));
  const made = madeNow();
  const gw = (...args: string[]) => {
    const r = Bun.spawnSync(["bun", join(PACKAGE_ROOT, "src", "cli", "main.ts"), ...args], { env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_RUNNER: "scripted", GW_NO_UPDATE_CHECK: "1", GW_NO_NOTICES: "1" } });
    return { code: r.exitCode, out: r.stdout.toString(), text: `${r.stdout}${r.stderr}`.replace(/\s+/g, " ") };
  };
  expect((await advance(t.f, ref, { runner, maxSteps: 1 })).status).toBe("blocked");

  const shown = gw("show", "acme/la-01");
  expect(shown.code).toBe(0);
  for (const said of [
    "acme/la-01 is at Build, and its setup.json is damaged", "Build · blocked", "Find lookalikes of recent wins",
    "plays/acme/la-01/setup.json isn't valid JSON (cut short, or edited by hand?)", "Restore it from git. Without a copy, a person first looks in Clay",
    "what was recorded with gw todo done are lost with the file (answers given with gw client resolve-call are in the ledger and still count)", "next: gw doctor",
  ]) expect(shown.text).toContain(said);
  expect(shown.text).not.toMatch(/internal error|JSON Parse error/);
  const json = gw("show", "acme/la-01", "--json");
  expect(json.code).toBe(0);
  expect(JSON.parse(json.out)).toMatchObject({ ref: "acme/la-01", stage: "build", status: "blocked", idea: "Find lookalikes of recent wins", damaged: { file: "plays/acme/la-01/setup.json" }, next: { command: "gw doctor" } });

  // Sent back with the file still there: Plan doesn't start, and the file is named.
  const early = gw("reopen", "acme/la-01", "--gate", "A", "--comment", "approve again, setup.json was damaged");
  expect(early.text).toContain("plays/acme/la-01/setup.json isn't valid JSON");
  expect(early.text).not.toContain("JSON Parse error");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "plan", status: "ready" });

  // The file out of the way, as the written steps have it: Plan and Gate A go on, and what the play has in Clay is used again.
  rmSync(at("setup.json"));
  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_a", status: "gate" });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(loadSetup(t.f, ref)).not.toBeNull();
  expect(madeNow()).toEqual(made);
  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
});

for (const [name, gate] of [["gateA", "A"], ["gateB", "B"]] as const) {
  test(`a cut-short setup.json at Gate ${gate}: the gate names the damage, and approving is refused before anything is created`, () => {
    from("gateB");
    const setup = readFileSync(at("setup.json"), "utf8");
    if (name === "gateA") {
      t.cleanup();
      from("gateA");
      writeFileSync(at("setup.json"), setup);
    }
    cut(at("setup.json"));
    const made = madeNow();
    const play = loadPlay(t.f, ref);
    expect(playDamage(t.f, play)?.problem).toMatch(/^plays\/acme\/la-01\/setup\.json isn't valid JSON.*can't know any more which signals/);
    expect(soundStep(t.f, play)).toMatchObject({ action: "repair", command: "gw doctor", needsHuman: true });
    expect(() => decideGate(t.f, ref, { gate, decision: "approved" })).toThrow(new RegExp(`Gate ${gate}: nothing was approved, because acme/la-01 is damaged .*which signals.*next: gw doctor`));
    expect(madeNow()).toEqual(made);
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: play.stage, status: "gate" });
    writeFileSync(at("setup.json"), setup);
    expect(playDamage(t.f, play)).toBeNull();
  });
}

for (const [what, change] of [
  ["{}", () => "{}"],
  ["null", () => "null"],
  ["a hand-edited record", (text: string) => JSON.stringify({ ...JSON.parse(text), at: "2020-01-01T00:00:00.000Z" })],
] as const) {
  test(`a setup.json that is valid JSON and not what gw signed (${what}): Gate A is refused with the same steps, and nothing is created`, () => {
    from("gateB");
    savePlay(t.f, { ...loadPlay(t.f, ref), stage: "gate_a", status: "gate" }); // planned again
    writeFileSync(at("setup.json"), change(readFileSync(at("setup.json"), "utf8")));
    const made = madeNow();
    const play = loadPlay(t.f, ref);
    expect(playDamage(t.f, play)?.problem).toMatch(/^plays\/acme\/la-01\/setup\.json (failed signature verification|isn't a setup record).*can't know any more which signals/);
    expect(soundStep(t.f, play)).toMatchObject({ action: "repair", command: "gw doctor", needsHuman: true });
    expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/Gate A: nothing was approved, because acme\/la-01 is damaged .*which signals.*next: gw doctor/);
    expect(madeNow()).toEqual(made);
    // Out of the way, as the written steps have a person do it, the gate opens again.
    rmSync(at("setup.json"));
    expect(playDamage(t.f, play)).toBeNull();
  });
}

for (const [what, damage] of [["cut-short", () => cut(at("approvals/A.json"))], ["missing", () => rmSync(at("approvals/A.json"))]] as const) {
  test(`a ${what} approvals/A.json at Gate B: approving is refused there, and the command it gives leads back to Gate A`, async () => {
    from("gateB");
    damage();
    expect(isGateApproved(t.f, ref, "A")).toBe(false);
    const command = 'gw reject acme/la-01 --gate B --to plan --comment "<what changed>"';
    expect(step()).toMatchObject({ action: "reject_gate", needsHuman: true, command });
    expect(() => decideGate(t.f, ref, { gate: "B", decision: "approved" })).toThrow(`(approvals/A.json) is ${what === "missing" ? "missing" : "damaged"}. Restore the file from git and approve again, or have the play planned and approved at Gate A again: ${command}`);
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(() => reopenGate(t.f, ref, { gate: "A", comment: "again" })).toThrow("reopen is for blocked, manual or stopped plays");
    decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "plan", comment: "approve again" });
    expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_a", status: "gate" });
  });
}

test("a setup.json that is gone before Build: the user approves Gate A again, and a retry is not offered", async () => {
  from("approved");
  rmSync(at("setup.json"));
  expect(await advance(t.f, ref, { runner, maxSteps: 1 })).toMatchObject({ status: "blocked" });
  expect(step()).toMatchObject({ action: "approve_gate", needsHuman: true, command: 'gw reopen acme/la-01 --gate A --comment "<the user\'s ruling>"' });
});

test("a cut-short prereqs.json names the command its gate takes, and that writes it again", async () => {
  for (const [state, gate] of [["gateA", "A"], ["gateB", "B"]] as const) {
    from(state);
    cut(at("prereqs.json"));
    expect(() => loadPrereqs(playDir(t.f, ref))).toThrow(`Restore it from git, or have it written again: gw reject acme/la-01 --gate ${gate} --to plan --comment "write the damaged file again"`);
    decideGate(t.f, ref, { gate, decision: "rejected", to: "plan", comment: "write the damaged file again" });
    expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_a", status: "gate" });
    expect(loadPrereqs(playDir(t.f, ref))).not.toBeNull();
    t.cleanup();
  }
});

/** The commands a cut-short prereqs.json ends with, for the play as `state` puts it. */
const printed = (state: Partial<PlayState>): string => {
  savePlay(t.f, { ...loadPlay(t.f, ref), ...state });
  try {
    loadPrereqs(playDir(t.f, ref));
  } catch (e) {
    return (e as Error).message.replace(/^.*(?=Restore it from git)/s, "");
  }
  throw new Error("prereqs.json reads");
};
/** Runs a line of gw commands in a shell, as a person pastes it. */
async function paste(line: string) {
  const p = Bun.spawn(["sh", "-c", `gw() { bun "${join(import.meta.dir, "../src/cli/main.ts")}" "$@"; }\n${line}`], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1", GW_RUNNER: "scripted", GW_SCENARIO: "lookalikes", GW_CLAY: "twin" },
  });
  const said = (await new Response(p.stdout).text()) + (await new Response(p.stderr).text());
  return { code: await p.exited, said };
}

for (const [from_, state, way] of [
  ["gateA", { stage: "plan", status: "ready" }, "gw run acme/la-01"],
  ["gateA", { stage: "clarify", status: "waiting_human" }, "gw run acme/la-01"],
  ["gateA", { stage: "gate_a", status: "blocked" }, "gw retry acme/la-01 --from plan"],
  ["approved", {}, 'gw stop acme/la-01 --comment "a file of the plan is damaged" && gw reopen acme/la-01 --gate A --comment "write the damaged file again"'],
  ["approved", { status: "running" }, 'gw stop acme/la-01 --force --comment "a file of the plan is damaged" && gw reopen acme/la-01 --gate A --comment "write the damaged file again"'],
  ["approved", { status: "blocked" }, 'gw reopen acme/la-01 --gate A --comment "write the damaged file again"'],
] as const) {
  test(`a cut-short prereqs.json, ${from_} ${JSON.stringify(state)}: the printed commands work as they are, and the file is written again`, async () => {
    from(from_);
    cut(at("prereqs.json"));
    expect(printed(state)).toBe(`Restore it from git, or have it written again: ${way}`);
    const { code, said } = await paste(way);
    expect(said).toContain("acme/la-01");
    expect(code).toBe(0);
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
    expect(loadPrereqs(playDir(t.f, ref))).not.toBeNull();
  });
}

/** A play whose workflow is live, stopped at Document. */
async function published(state: Partial<PlayState> = { stage: "document", status: "blocked" }) {
  if (!saved.done) {
    from("gateB");
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The sample client has no holdout data", ackNoStandards: true, asIs: true });
    await advance(t.f, ref, { runner });
    expect(loadPlay(t.f, ref)).toMatchObject({ status: "done" });
    keep("done");
    t.cleanup();
  }
  from("done");
  savePlay(t.f, { ...loadPlay(t.f, ref), ...state });
}
const copy = () => at(".greenware/approved/A.json");
const putBack = () => readEvents(t.f, ref).flatMap((e) => (e.data.putBack ? [e.data.putBack as { files: string[]; kept: string[] }] : []));
const BY_GIT = "Restore it from git or a backup, then gw retry acme/la-01. acme/la-01 is already published, so gw doesn't plan it again. With neither, leave the play as it is: its workflow stays in Clay as published, and only the play's write-up is missing";

for (const [file, damage] of [["prereqs.json", cut], ["prereqs.json", (path: string) => rmSync(path)], ["contract.json", cut], ["plan.md", cut]] as const) {
  test(`${file} of a published play is ${damage === cut ? "cut short" : "gone"} and git has no copy: gw retry puts back what Gate A approved and finishes the play`, async () => {
    await published();
    const whole = readFileSync(at(file), "utf8");
    damage(at(file));
    if (file === "prereqs.json" && damage === cut) {
      expect(() => loadPrereqs(playDir(t.f, ref))).toThrow("To put back the copy kept when Gate A was approved: gw retry acme/la-01. If it stops here again, restore the file from git or a backup first. acme/la-01 is already published, so gw doesn't plan it again");
    }
    const broken = damage === cut ? readFileSync(at(file), "utf8") : null;
    const { code, said } = await paste("gw retry acme/la-01");
    expect(code).toBe(0);
    expect(said).toContain(`Put back ${file} as Gate A approved it, from the copy kept then.${broken === null ? "" : " What was there is in .greenware/approved/replaced/"}`);
    expect(loadPlay(t.f, ref)).toMatchObject({ status: "done" });
    // With the verdicts Verify wrote into the contract since.
    expect(readFileSync(at(file), "utf8")).toBe(whole);
    const [put, ...more] = putBack();
    expect([put!.files, more]).toEqual([[file], []]);
    expect(put!.kept.map((x) => readFileSync(at(x), "utf8"))).toEqual(broken === null ? [] : [broken]);
  });
}

for (const command of ["gw retry acme/la-01", "gw run acme/la-01"]) {
  test(`golive.md and prereqs.json are damaged and gw was cut off at Document: ${command} puts both back before anything reads them`, async () => {
    await published();
    // As a killed run leaves it: ready to go on, with its last attempt interrupted.
    const play = loadPlay(t.f, ref);
    savePlay(t.f, { ...play, status: "ready", statusMessage: "Interrupted: gw was stopped", attempts: [...play.attempts, { ...play.attempts.at(-1)!, stage: "document", outcome: "interrupted" }] });
    cut(at("golive.md"));
    cut(at("prereqs.json"));
    const { code, said } = await paste(command);
    expect(said).not.toContain("gw reopen");
    expect(code).toBe(0);
    expect(loadPlay(t.f, ref)).toMatchObject({ status: "done" });
    expect(putBack().map((x) => [...x.files].sort())).toEqual([["golive.md", "prereqs.json"]]);
    if (command.startsWith("gw retry")) expect(said).toContain("Put back prereqs.json, golive.md as Gate A approved them");
  });
}

const asUser = process.getuid?.() === 0 ? test.skip : test;
const aside = () => putBack().flatMap((x) => x.kept).map(at);

asUser("a file gw has no permission to read is moved aside as it is, and said, by gw retry and by a run that was cut off", async () => {
  for (const status of ["blocked", "ready"] as const) {
    await published({ stage: "document", status, ...(status === "ready" ? { statusMessage: "Interrupted: gw was stopped" } : {}) });
    const whole = readFileSync(at("plan.md"), "utf8");
    writeFileSync(at("plan.md"), `${whole}A line of mine\n`);
    chmodSync(at("plan.md"), 0o000);
    const { code, said } = await paste("gw retry acme/la-01");
    expect([code, readFileSync(at("plan.md"), "utf8")]).toEqual([0, whole]);
    expect(said).toContain("Put back plan.md as Gate A approved it, from the copy kept then. What was there is in .greenware/approved/replaced/");
    expect(aside()).toHaveLength(1);
    chmodSync(aside()[0]!, 0o600);
    expect(readFileSync(aside()[0]!, "utf8")).toBe(`${whole}A line of mine\n`);
    t.cleanup();
  }
});

test("a file that isn't UTF-8 keeps its own bytes when it is moved aside", async () => {
  await published();
  const whole = readFileSync(at("spec.md"));
  const latin = Buffer.concat([whole, Buffer.from("Caf\u00e9\n", "latin1")]);
  writeFileSync(at("spec.md"), latin);
  expect((await paste("gw retry acme/la-01")).code).toBe(0);
  expect(readFileSync(at("spec.md")).equals(whole)).toBe(true);
  expect(readFileSync(aside()[0]!).equals(latin)).toBe(true);
});

for (const file of ["plan.md", "contract.json", "prereqs.json", "golive.md"]) {
  test(`a folder where ${file} should be is moved aside with what is in it, and the play finishes`, async () => {
    await published();
    const whole = readFileSync(at(file), "utf8");
    rmSync(at(file));
    mkdirSync(at(file));
    writeFileSync(join(at(file), "mine.txt"), "mine");
    const { code, said } = await paste("gw retry acme/la-01");
    expect(said).not.toContain("internal error");
    expect(said).toContain(`Put back ${file} as Gate A approved it`);
    expect([code, readFileSync(at(file), "utf8")]).toEqual([0, whole]);
    expect(readFileSync(join(aside()[0]!, "mine.txt"), "utf8")).toBe("mine");
  });
}

test("a move aside that fails stops the play with the reason, and nothing is put back", async () => {
  await published();
  // A file where the folder for them should be.
  writeFileSync(at(".greenware/approved/replaced"), "");
  cut(at("prereqs.json"));
  rmSync(at("golive.md"));
  const left = readFileSync(at("prereqs.json"), "utf8");
  for (const command of ["gw retry acme/la-01", "gw run acme/la-01"]) {
    if (command.startsWith("gw run")) savePlay(t.f, { ...loadPlay(t.f, ref), status: "ready" });
    const { code, said } = await paste(command);
    expect(code).not.toBe(0);
    expect(said.replace(/\s+/g, " ")).toMatch(/Greenware couldn't put back prereqs\.json, golive\.md as Gate A approved them: E\w+/);
    expect([readFileSync(at("prereqs.json"), "utf8"), existsSync(at("golive.md")), putBack()]).toEqual([left, false, []]);
  }
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "document", status: "blocked" });
  expect(loadPlay(t.f, ref).statusMessage).toContain("Nothing was changed. Make sure your user may write in plays/acme/la-01 and in .greenware/approved there, or restore the damaged file from git or a backup, then gw retry acme/la-01");
  rmSync(at(".greenware/approved/replaced"));
  expect((await paste("gw retry acme/la-01")).code).toBe(0);
});

asUser("the second of two moves fails: the first file is back where it was", async () => {
  await published();
  cut(at("plan.md"));
  const left = readFileSync(at("plan.md"), "utf8");
  // A folder its owner may not write in can't be moved to another one.
  rmSync(at("prereqs.json"));
  mkdirSync(at("prereqs.json"));
  chmodSync(at("prereqs.json"), 0o500);
  const { code, said } = await paste("gw retry acme/la-01");
  chmodSync(at("prereqs.json"), 0o700);
  expect(code).not.toBe(0);
  expect(said).toContain("Nothing was changed.");
  expect([readFileSync(at("plan.md"), "utf8"), readdirSync(at("prereqs.json")), readdirSync(at(".greenware/approved/replaced")), putBack()]).toEqual([left, [], [], []]);
});

test("a contract is put back only with verdicts gw accepted: a changed report never makes a failed check a passed one", async () => {
  await published();
  cut(at("contract.json"));
  const report = readFileSync(at("verification.json"), "utf8");
  const left = readFileSync(at("contract.json"), "utf8");
  const v = JSON.parse(report);
  v.verdicts[0].evidence += " (changed)";
  writeFileSync(at("verification.json"), JSON.stringify(v, null, 2));
  const { code, said } = await paste("gw retry acme/la-01");
  expect(code).not.toBe(0);
  expect(said.replace(/\s+/g, " ")).toContain("Verify's verdicts can't be told: verification.json or snapshot.json is damaged, or changed since gw accepted the report. Nothing was changed.");
  expect([readFileSync(at("contract.json"), "utf8"), putBack()]).toEqual([left, []]);
  // Gate B's approval covers the report too, as for a play whose own record of it is gone.
  writeFileSync(at("verification.json"), report);
  savePlay(t.f, { ...loadPlay(t.f, ref), verifiedReportHash: undefined });
  expect((await paste("gw retry acme/la-01")).code).toBe(0);
  expect(putBack().map((x) => x.files)).toEqual([["contract.json"]]);
});

test("a contract that comes back with another play or other answers than the one that was there names them", async () => {
  await published();
  const c = JSON.parse(readFileSync(at("contract.json"), "utf8"));
  const { id } = c.assertions[0];
  writeFileSync(at("contract.json"), JSON.stringify({ ...c, play: "acme/other", assertions: [{ ...c.assertions[0], statement: "Another check", answers: ["Q9"] }, ...c.assertions.slice(1)] }));
  const { code, said } = await paste("gw retry acme/la-01");
  expect(code).toBe(0);
  expect(said).toContain(`In contract.json this changed with it: play (it said "acme/other", and now "${c.play}"); answers of ${id} (it said Q9, and now ${c.assertions[0].answers?.join(", ") ?? "none"}).`);
});

test("gw run says which edited file it replaced and where the old one is, also one a run that was killed had moved", async () => {
  await published({ stage: "document", status: "ready" });
  writeFileSync(at("plan.md"), `${readFileSync(at("plan.md"), "utf8")}Edited.\n`);
  // Killed after the move, before the file was written again.
  mkdirSync(at(".greenware/approved/replaced"), { recursive: true });
  writeFileSync(at(".greenware/approved/replaced/2026-01-01T00-00-00-000Z-spec.md"), "mine");
  rmSync(at("spec.md"));
  const { code, said } = await paste("gw run acme/la-01");
  expect(code).toBe(0);
  expect(said).toMatch(/acme\/la-01: Put back spec\.md, plan\.md as Gate A approved them, from the copy kept then\. What was there is in .*replaced\/2026-01-01T00-00-00-000Z-spec\.md.*-plan\.md in the play's folder/);
  expect(readFileSync(aside().find((x) => x.endsWith("-plan.md"))!, "utf8")).toEndWith("Edited.\n");
  expect(readdirSync(at(".greenware/approved")).sort()).toEqual(["A.json", "replaced"]);
});

test("the copy of what Gate A approved is used only when it is exactly that, and only for a published play", async () => {
  for (const spoil of [
    () => writeFileSync(copy(), readFileSync(copy(), "utf8").replace("lookalike", "another")),
    () => cut(copy()),
    () => rmSync(copy()),
    // An approval nobody signed.
    () => writeFileSync(at("approvals/A.json"), readFileSync(at("approvals/A.json"), "utf8").replace('"by": "', '"by": "x')),
  ]) {
    await published();
    spoil();
    cut(at("prereqs.json"));
    const left = readFileSync(at("prereqs.json"), "utf8");
    await paste("gw retry acme/la-01");
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "document", status: "blocked" });
    expect([readFileSync(at("prereqs.json"), "utf8"), putBack()]).toEqual([left, []]);
    t.cleanup();
  }
  // Before Publish an edited plan is the person's to approve again, never undone.
  from("approved");
  writeFileSync(at("plan.md"), `${readFileSync(at("plan.md"), "utf8")}\nEdited.\n`);
  expect((await advance(t.f, ref, { runner, maxSteps: 1 })).status).toBe("blocked");
  expect(readFileSync(at("plan.md"), "utf8")).toEndWith("Edited.\n");
  expect(putBack()).toEqual([]);
});

test("a cut-short prereqs.json of a published play without a copy: git or a backup is the way back, and no command that gw refuses is named", async () => {
  await published({});
  rmSync(copy());
  const whole = readFileSync(at("prereqs.json"), "utf8");
  cut(at("prereqs.json"));
  expect(printed({})).toBe("Restore it from git. acme/la-01 is finished, so gw doesn't plan it again");
  expect(() => reopenGate(t.f, ref, { gate: "A", comment: "write the damaged file again" })).toThrow("This play is finished");
  expect(printed({ stage: "document", status: "blocked" })).toBe(BY_GIT);
  // Retried without the file, it stops, and gw reopen isn't the step: it refuses a published play.
  const { said } = await paste("gw retry acme/la-01");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "document", status: "blocked" });
  expect(step()).toMatchObject({ action: "retry", needsHuman: true, command: "gw retry acme/la-01" });
  expect(step().reason).toContain("the play is already published");
  expect(step().reason).toContain("restore the changed file from git, then retry");
  expect(said).not.toContain("gw reopen");
  expect((await paste("gw show acme/la-01")).said.replace(/\s+/g, " ")).toContain(BY_GIT);
  writeFileSync(at("prereqs.json"), whole);
  expect((await paste("gw retry acme/la-01")).code).toBe(0);
  expect(loadPlay(t.f, ref)).toMatchObject({ status: "done" });
});

test("gw doctor never says to move a play out of plays/ once its workflow may be live", async () => {
  const fix = () => { process.env.GW_HOME = t.f.root; return runDoctor().find((c) => c.name === "play acme/la-01")?.fix; };
  await published({});
  writeFileSync(at("state.json"), "{");
  expect(fix()).toBe("restore plays/acme/la-01/state.json from git or a backup, then run gw doctor again. Leave plays/acme/la-01 where it is: its workflow may be live, and gw knows of it only from there");
  // Approved at Gate B: the publish may have been sent.
  rmSync(at("published.json"));
  expect(fix()).toContain("its workflow may be live");
  t.cleanup();
  from("gateB");
  writeFileSync(at("state.json"), "{");
  expect(fix()).toBe("restore plays/acme/la-01/state.json from git, or move plays/acme/la-01 out of plays/, then run gw doctor again");
});

test("a cut-short approval before Build never counts: the user approves again, or restores the file", async () => {
  from("approved");
  cut(at("approvals/A.json"));
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  expect((await advance(t.f, ref, { runner, maxSteps: 1 })).status).toBe("blocked");
  expect(step()).toMatchObject({ action: "reopen", needsHuman: true, command: 'gw reopen acme/la-01 --gate A --comment "approve again, approvals/A.json was damaged"', alternatives: [{ command: "gw retry acme/la-01" }] });
});

test("a cut-short snapshot.json: the way on is Build, which records it again", async () => {
  from("gateB");
  cut(at("snapshot.json"));
  resetForRetry(t.f, savePlay(t.f, { ...loadPlay(t.f, ref), stage: "verify", status: "stopped" }));
  expect(await advance(t.f, ref, { runner, maxSteps: 1 })).toMatchObject({ stage: "verify", status: "blocked" });
  expect(step()).toMatchObject({ action: "retry", command: "gw retry acme/la-01 --from build" });
  resetForRetry(t.f, ref, "build");
  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
});

test("a cut-short resources.json is named, and never read as nothing made", () => {
  from("approved");
  const path = join(t.f.root, "clients", "acme", "resources.json");
  cut(path);
  expect(() => loadResources(t.f, loadClient(t.f, "acme"))).toThrow(/clients\/acme\/resources\.json is not valid JSON \(.*\)\. Restore it from git$/);
});

test("a stop on a test run Clay hasn't listed says how long is left, on the line that is shown first", () => {
  from("gateB");
  const refused = JSON.stringify({ error: { code: "budget_unverifiable", message: `an earlier test call ended without naming its runs, and Clay can take a while to list them; ${"x".repeat(400)}`, details: { allowedClasses: ["read"], retryAfterSeconds: 240 } } });
  const stop = (agoSeconds: number) => {
    const play = loadPlay(t.f, ref);
    const ended = new Date(Date.now() - agoSeconds * 1000).toISOString();
    const attempt = { ...play.attempts.at(-1)!, stage: "verify" as const, outcome: "blocked" as const, errors: [refused], startedAt: ended, endedAt: ended };
    return nextStep(t.f, setStatus(t.f, savePlay(t.f, { ...play, stage: "verify", attempts: [...play.attempts, attempt] }), "blocked", "Verify stopped"));
  };
  const next = stop(0);
  expect(next.command).toBe("gw retry acme/la-01");
  expect(next.reason).toMatch(/^wait (239|240) seconds \(until \d\d:\d\d.*\): what an earlier test run did isn't known yet/);
  expect(stop(300).reason).toStartWith("an earlier test run has had its time to show in Clay. Then retry");
});
