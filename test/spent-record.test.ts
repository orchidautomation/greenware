/**
 * A ledger that reads but holds less than was spent (ORCHID-742): each play's own signed copy of its records says so at
 * the gate and in `gw doctor`, and counts against the credit limit. A client or play without one gets no false alarm.
 */
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { addResource } from "../src/clay/resources.ts";
import { setRunCosts } from "../src/clay/twin-faults.ts";
import { interruptedCallsCheck, shortLedgerChecks } from "../src/cli/doctor.ts";
import { interruptedClayCalls } from "../src/cli/views.ts";
import { spentCredits } from "../src/core/credits.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { appendJsonl } from "../src/core/fsutil.ts";
import { decideGate, gateReview } from "../src/core/gates.ts";
import { shortLedger } from "../src/core/ledger-notes.ts";
import { ledgerSince, markLedger } from "../src/core/ledger-mark.ts";
import { ledgerPath, readLedger, resolveInterruptedCall } from "../src/core/ledger.ts";
import { meterLines, recordRuns } from "../src/core/meter.ts";
import { createPlay, loadPlay, type PlayRef, readEvents, savePlay } from "../src/core/play.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { keepSpent, lostLines, spentRecordPath, wholeLines } from "../src/core/spent-record.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { factoryAtGateA, fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

let t: TempFactory;
afterEach(() => t?.cleanup());

const ledger = () => ledgerPath(t.f, "acme");
const errorOf = (r: { stderr: string }) => (JSON.parse(r.stderr.trim()) as { error: { code: string; message: string } }).error;
const gw = (...args: string[]) => {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], { stdin: "ignore", env: { ...process.env, GW_HOME: t.f.root, GREENWARE_STATE_DIR: join(t.f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" } as Record<string, string> });
  return { code: r.exitCode, out: `${r.stdout}`, all: `${r.stdout}${r.stderr}`.replace(/\s+/g, " ") };
};
/** The first thing a gate says under its workspace: the first line of READ THIS FIRST, or the workspace when nothing stands there. */
const gateLine = (play: PlayRef, gate: "A" | "B" = "B") => {
  const all = gateReviewLines(t.f, loadPlay(t.f, play), gate);
  const line = all[all.findIndex((l) => l.text === "READ THIS FIRST") + 1]!;
  return { ...line, text: line.text.trim() };
};

/** The ways a ledger that still reads comes to hold less. `backup` is what it held when the backup was made. */
const LOSSES: Record<string, (backup: Buffer) => void> = {
  "an older backup put back": (backup) => fs.writeFileSync(ledger(), backup),
  emptied: () => fs.writeFileSync(ledger(), ""),
  deleted: () => fs.rmSync(ledger()),
  "filled with NUL bytes": () => fs.writeFileSync(ledger(), Buffer.alloc(fs.statSync(ledger()).size)),
};

/** A twin draft with rows; each run costs what `costs` says. */
function draft(costs: number[]) {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "Spent probe", { id: "spent" });
  const build = { factory: t.f, client: loadClient(t.f, "acme"), play, stage: "build" as const, mode: "twin" as const };
  const verify = { ...build, stage: "verify" as const };
  const json = (r: { json?: unknown }) => r.json as Record<string, any>;
  const wf: string = json(clayx(["workflows", "create", "--name", "Probe"], build)).id;
  const trigger: string = json(clayx(["workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}'], build)).workflowNodeId;
  clayx(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "agent", name: "Research", agentName: "Research", agentPrompt: "Find the domain", tools: [], incomingEdges: [{ sourceNode: trigger }] })], build);
  const row: string = json(clayx(["workflows", "test-data", "seed", wf], verify)).data[0].id;
  setRunCosts(t.f.root, costs.map((data) => ({ data, action: 0 })));
  const run = () => clayx(["workflows", "test-data", "run", wf, "--rows", row], verify);
  return { play, wf, run, spent: () => spentCredits(t.f, play).total };
}

describe("a ledger that lost what a play spent", () => {
  for (const [how, lose] of Object.entries(LOSSES)) {
    test(`${how}: the play's record counts against the limit, and is said with both numbers`, () => {
      const d = draft([39, 180, 5]);
      expect(d.run().exitCode).toBe(0);
      expect(d.run().exitCode).toBe(0); // reads what the first cost
      const backup = fs.readFileSync(ledger());
      expect(d.run().exitCode).toBe(0);
      expect(clayx(["workflows", "runs", "list", d.wf], { factory: t.f, client: loadClient(t.f, "acme"), play: d.play, stage: "verify", mode: "twin" }).exitCode).toBe(0);
      const before = d.spent();
      expect(before).toBeGreaterThan(200);
      expect(shortLedger(t.f, loadPlay(t.f, d.play))).toBeNull();

      lose(backup);
      expect(d.spent()).toBe(before);
      const said = gateLine(d.play);
      expect(said.tone).toBe("bad");
      expect(said.text).toMatch(/^clients\/acme\/ledger\.jsonl has lost \d+ records? of acme\/spent: it says [\d.]+ credits? spent and \d+ unanswered calls?, and the play's own signed record /);
      expect(said.text).toContain(`the play's own signed record ${before} credits spent and 0 unanswered calls`);
      if (how !== "an older backup put back") expect(said.text).toContain("it says 0 credits spent and 0 unanswered calls");
      expect(shortLedgerChecks(t.f, "acme")).toMatchObject([{ name: "client acme ledger", ok: null, detail: expect.stringContaining(`${before} credits spent`) }]);

      // The limit is on what was spent, whatever the ledger says, and a new line in it hides nothing.
      t.f.config.maxCreditsPerPlay = 200;
      expect(errorOf(d.run()).code).toBe("budget_exhausted");
      expect(gateLine(d.play).text).toContain("has lost");
    });
  }

  // The ledger is read by position. A copy sorted by time would put a call after its own answer, and charge it twice.
  for (const [clock, step] of Object.entries({ "stands still": 0, "is set back 2 seconds before each call": -2_000 })) {
    test(`the copy keeps the ledger's order when the clock ${clock}`, () => {
      const d = draft([39, 180, 5, 7]);
      let now = Date.now() + 1000;
      const run = () => {
        setSystemTime(new Date((now += step)));
        expect(d.run().exitCode).toBe(0);
      };
      try {
        run();
        run();
        const backup = fs.readFileSync(ledger());
        run();
        const before = d.spent();
        const whole = meterLines(ledger()).filter((l) => l.play === "acme/spent");
        fs.writeFileSync(ledger(), backup);
        expect(wholeLines(t.f, loadPlay(t.f, d.play))).toEqual(whole);
        expect(d.spent()).toBe(before);
        // What is written after the loss comes after what was lost.
        run();
        const after = d.spent();
        const added = meterLines(ledger()).slice(backup.toString().trimEnd().split("\n").length);
        expect(added.length).toBeGreaterThan(0);
        expect(wholeLines(t.f, loadPlay(t.f, d.play)).slice(whole.length)).toEqual(added);
        fs.rmSync(ledger());
        expect(d.spent()).toBe(after);
      } finally {
        setSystemTime();
      }
    });
  }

  test("what was lost goes back between the other plays' lines by time, and before what the play did since", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "Order probe", { id: "order" });
    const from = Date.parse(loadPlay(t.f, play).createdAt);
    const line = (name: string, callId: string, after: number) => ({ callId, ts: new Date(from + after).toISOString(), play: `acme/${name}`, mode: "twin", args: [], class: "mutate", exitCode: 0 });
    const write = (...lines: object[]) => fs.writeFileSync(ledger(), lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
    const [own1, own2, own3] = [line("order", "own1", 1), line("order", "own2", 3), line("order", "own3", 5)];
    const [other1, other2] = [line("other", "other1", 2), line("other", "other2", 4)];
    write(own1, other1, own2, other2, own3);
    keepSpent(t.f, play);
    const order = () => wholeLines(t.f, loadPlay(t.f, play)).map((l) => l.callId);
    write(own1, other1, other2);
    expect(order()).toEqual(["own1", "other1", "own2", "other2", "own3"]);
    // One written since, by a clock set back.
    write(own1, other1, line("order", "own4", 0), other2);
    expect(order()).toEqual(["own1", "other1", "own2", "own3", "own4", "other2"]);
    write(other1, own3);
    expect(order()).toEqual(["own1", "other1", "own2", "own3"]);
  });

  test("what a run is asked about after a cut-off holds the calls the ledger lost since it began, and none from before", () => {
    const d = draft([39, 180, 5]);
    d.run();
    const old = fs.readFileSync(ledger(), "utf8").trimEnd().split("\n");
    fs.writeFileSync(ledger(), `${old.slice(0, -2).join("\n")}\n`); // lost before the run
    clayx(["workflows", "create", "--name", "Between"], { factory: t.f, client: loadClient(t.f, "acme"), play: d.play, stage: "build", mode: "twin" });
    const mark = markLedger(t.f, "acme");
    const backup = fs.readFileSync(ledger());
    d.run();
    const ran = readLedger(t.f, "acme").calls.at(-1)!;
    fs.writeFileSync(ledger(), backup);
    const calls = (play?: ReturnType<typeof loadPlay>) => ledgerSince(t.f, "acme", mark, play)!.calls.filter((c) => c.class === "spend").map((c) => c.callId);
    expect([calls(), calls(loadPlay(t.f, d.play))]).toEqual([[], [ran.callId]]);
  });

  test("the ledger put back is whole again, and nothing is said", () => {
    const d = draft([39, 180]);
    d.run();
    d.run();
    const whole = fs.readFileSync(ledger());
    fs.rmSync(ledger());
    expect(gateLine(d.play).text).toContain("has lost");
    fs.writeFileSync(ledger(), whole);
    expect(shortLedger(t.f, loadPlay(t.f, d.play))).toBeNull();
    expect(shortLedgerChecks(t.f, "acme")).toEqual([]);
  });

  test("another play's gate says the client's ledger lost records too", () => {
    const d = draft([39]);
    d.run();
    const other = createPlay(t.f, "acme", "Another", { id: "other" });
    expect(gateLine(other).text).not.toContain("ledger.jsonl");
    fs.writeFileSync(ledger(), "");
    expect(gateLine(other).text).toBe("clients/acme/ledger.jsonl has lost records of 1 other play of acme too: gw doctor names them.");
  });

  test("a call that never answered is still open, and a person can still record what happened to it", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "Open probe", { id: "open" });
    const ts = new Date().toISOString();
    appendJsonl(ledger(), { phase: "started", callId: "c1", ts, play: "acme/open", stage: "build", mode: "twin", args: ["workflows", "create"], class: "mutate", pid: 1, host: "h", deadline: ts });
    keepSpent(t.f, play);
    fs.writeFileSync(ledger(), "");
    expect(interruptedClayCalls(t.f, loadPlay(t.f, play)).map((c) => c.callId)).toEqual(["c1"]);
    expect(gateLine(play).text).toContain("it says 0 credits spent and 0 unanswered calls, and the play's own signed record 0 credits spent and 1 unanswered call.");
    expect(interruptedCallsCheck(t.f, "acme")!.fix).toContain("gw client resolve-call acme c1");
    resolveInterruptedCall(t.f, "acme", "c1", "did-not-happen", { by: "sam" });
    expect(interruptedClayCalls(t.f, loadPlay(t.f, play))).toEqual([]);
    // What the person recorded is kept too, should the ledger be lost again.
    fs.rmSync(ledger());
    expect(interruptedClayCalls(t.f, loadPlay(t.f, play))).toEqual([]);
  });

  test("the copy holds a call before Clay is asked, and its answer as soon as there is one", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "Live probe", { id: "live" });
    const copy = spentRecordPath(t.f, play);
    const during = join(t.f.root, "during.json");
    addResource(t.f, loadClient(t.f, "acme"), { kind: "workflow", id: "wf_mine", name: "draft", createdAt: "x", stage: "build", play: "acme/live", workspaceId: "ws_demo", mode: "live" });
    const before = process.env.GW_CLAY_BIN;
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `  "workflows update") cp '${copy}' '${during}'; echo '{"id":"wf_mine"}';;`);
    try {
      const r = clayx(["workflows", "update", "wf_mine", "--name", "Probe"], { factory: t.f, client: loadClient(t.f, "acme"), play, stage: "build", mode: "live" });
      expect([r.exitCode, r.stderr]).toEqual([0, ""]);
    } finally {
      if (before === undefined) delete process.env.GW_CLAY_BIN;
      else process.env.GW_CLAY_BIN = before;
    }
    // Killed here, with the ledger lost too, the call would still be known.
    expect((JSON.parse(fs.readFileSync(during, "utf8")) as { lines: object[] }).lines).toEqual([expect.objectContaining({ phase: "started", play: "acme/live" })]);
    // Answered, it isn't left as an unanswered call once the ledger is lost.
    fs.rmSync(ledger());
    expect(lostLines(t.f, loadPlay(t.f, play)).map((l) => [l.phase, l.exitCode])).toEqual([["started", undefined], [undefined, 0]]);
  });
});

test("Gate B through the CLI: gw show, gw approve and gw doctor say it, and the approval keeps it on record", async () => {
  t = await factoryAtGateA();
  const P = { client: "acme", id: "p-01" };
  const runner = new ScriptedRunner("lookalikes");
  decideGate(t.f, P, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" });
  await advance(t.f, P, { runner });
  expect(loadPlay(t.f, P).stage).toBe("gate_b");
  expect(gw("show", "acme/p-01").all).not.toContain("ledger.jsonl");
  // With neither file, the Build the engine signed still shows that Clay was called, whatever gw itself reads at the gate.
  const [whole, copy] = [fs.readFileSync(ledger(), "utf8"), fs.readFileSync(spentRecordPath(t.f, P))];
  const build = loadPlay(t.f, P).attempts.find((a) => a.stage === "build")!;
  const unknown = `clients/acme/ledger.jsonl holds no Clay call from acme/p-01's Build of ${build.startedAt.slice(0, 16).replace("T", " ")} UTC, though it succeeded: what was spent then isn't known`;
  fs.rmSync(ledger());
  fs.rmSync(spentRecordPath(t.f, P));
  expect(gw("show", "acme/p-01").all).toContain(unknown);
  expect(gw("approve", "acme/p-01", "--gate", "B").code).not.toBe(0);
  expect(fs.readFileSync(ledger(), "utf8")).toContain('"play":"acme/p-01"');
  expect(gw("show", "acme/p-01").all).toContain(unknown);
  expect(gw("doctor").all).toContain(unknown);
  // Nor does a ledger from before that Build, which has other calls of the play.
  const older = JSON.stringify({ ts: new Date(Date.parse(build.startedAt) - 1).toISOString(), callId: "c0", play: "acme/p-01", stage: "plan", mode: "twin", args: ["workflows", "list"], class: "read", exitCode: 0, denied: null });
  fs.writeFileSync(ledger(), `${older}\n`);
  fs.rmSync(spentRecordPath(t.f, P), { force: true });
  expect(shortLedger(t.f, loadPlay(t.f, P))).toBe(unknown);
  fs.writeFileSync(ledger(), whole);
  fs.writeFileSync(spentRecordPath(t.f, P), copy);
  expect(shortLedger(t.f, loadPlay(t.f, P))).toBeNull();

  fs.writeFileSync(ledger(), "");
  const said = /clients\/acme\/ledger\.jsonl has lost \d+ records of acme\/p-01: it says 0 credits spent/;
  expect(gw("show", "acme/p-01").all).toMatch(said);
  expect(gw("doctor").all).toMatch(said);
  const approved = gw("approve", "acme/p-01", "--gate", "B", "--accept-unverified", "Twin demo has no holdouts", "--ack-no-standards", "--no-run", "--json");
  expect(JSON.parse(approved.out)).toMatchObject({ ok: true, ledger: [expect.stringMatching(said)] });
  expect([approved.code, approved.all]).toEqual([0, expect.stringMatching(said)]);
  expect(readEvents(t.f, P).filter((e) => e.type === "gate.decided").at(-1)!.data).toMatchObject({ gate: "B", ledger: [expect.stringMatching(said)] });
});

describe("no false alarm", () => {
  test("a brand-new client and play, before and after a first call", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "New", { id: "new" });
    expect(fs.existsSync(ledger())).toBe(false);
    expect(gateLine(play, "A").text).not.toContain("ledger.jsonl");
    clayx(["workflows", "create", "--name", "Probe"], { factory: t.f, client: loadClient(t.f, "acme"), play, stage: "build", mode: "twin" });
    expect(shortLedger(t.f, loadPlay(t.f, play))).toBeNull();
  });

  test("a play from v0.20.1: old lines, its spend in the play's state, and no record", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "Old", { id: "old" });
    const ts = new Date().toISOString();
    const base = { ts, play: "acme/old", stage: "verify", mode: "twin", args: ["workflows", "test-data", "run", "wf_1"], class: "spend" };
    appendJsonl(ledger(), { ...base, phase: "started", callId: "c1", pid: 1, host: "h", deadline: ts });
    appendJsonl(ledger(), { ...base, callId: "c1", exitCode: 0, testRuns: [{ rowId: "r1", runId: "run_1" }] });
    savePlay(t.f, { ...loadPlay(t.f, play), spend: { ...loadPlay(t.f, play).spend, actualCredits: 12, countedRuns: ["run_1"] } });
    expect(shortLedger(t.f, loadPlay(t.f, play))).toBeNull();
    keepSpent(t.f, play); // its first gate or call under this gw
    expect([shortLedger(t.f, loadPlay(t.f, play)), spentCredits(t.f, play).total]).toEqual([null, 12]);
  });

  test("showing a gate is enough to put an older play's lines on record", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "Old", { id: "old" });
    const ts = new Date().toISOString();
    appendJsonl(ledger(), { phase: "started", callId: "c1", ts, play: "acme/old", stage: "build", mode: "twin", args: [], class: "mutate", pid: 1, host: "h", deadline: ts });
    savePlay(t.f, { ...loadPlay(t.f, play), stage: "gate_a" });
    gateReview(t.f, play, "A");
    fs.rmSync(ledger());
    expect(shortLedger(t.f, loadPlay(t.f, play))).toContain("has lost 1 record of acme/old");
  });

  test("Clay correcting a cost downwards, and a person saying a call never happened", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "Corrected", { id: "corrected" });
    const ts = new Date().toISOString();
    const base = { ts, play: "acme/corrected", stage: "verify", mode: "twin", args: [], class: "spend", pid: 1, host: "h", deadline: ts };
    appendJsonl(ledger(), { ...base, phase: "started", callId: "c1", starts: { workflowId: "wf_1", runs: 1, kind: "full", shape: null } });
    appendJsonl(ledger(), { ...base, callId: "c1", exitCode: 0, started: ["run_1"] });
    recordRuns(t.f, play, "twin", Date.now(), [{ runId: "run_1", workflowId: "wf_1", status: "completed", cost: { data: 30, action: 0 } }]);
    expect(spentCredits(t.f, play).total).toBe(30);
    Bun.sleepSync(5);
    recordRuns(t.f, play, "twin", Date.now(), [{ runId: "run_1", workflowId: "wf_1", status: "completed", cost: { data: 10, action: 0 }, final: true }]);
    appendJsonl(ledger(), { ...base, phase: "started", callId: "c2", starts: { workflowId: "wf_1", runs: 1, kind: "full", shape: null } });
    keepSpent(t.f, play);
    resolveInterruptedCall(t.f, "acme", "c2", "did-not-happen", { by: "sam" });
    expect([spentCredits(t.f, play).total, shortLedger(t.f, loadPlay(t.f, play))]).toEqual([10, null]);
  });

  test("a new play with the name of an earlier one", () => {
    const d = draft([39]);
    d.run();
    fs.rmSync(ledger());
    savePlay(t.f, { ...loadPlay(t.f, d.play), createdAt: new Date(Date.now() + 5).toISOString() });
    expect([shortLedger(t.f, loadPlay(t.f, d.play)), d.spent()]).toEqual([null, 0]);
    // Nor are the earlier one's lines, still in the ledger, taken for the new one's.
    const line = { play: "acme/spent", stage: "build", mode: "twin", args: [], class: "mutate", exitCode: 0 };
    appendJsonl(ledger(), { ...line, callId: "earlier", ts: new Date(Date.now() - 60_000).toISOString() });
    appendJsonl(ledger(), { ...line, callId: "own", ts: new Date(Date.now() + 10).toISOString() });
    Bun.sleepSync(20); // until its creation is past
    keepSpent(t.f, d.play);
    fs.rmSync(ledger());
    expect(lostLines(t.f, loadPlay(t.f, d.play)).map((l) => l.callId)).toEqual(["own"]);
  });
});

test("a record the engine didn't write is said at the gate, counts for nothing and isn't replaced", () => {
  const d = draft([39, 20]);
  d.run();
  const path = spentRecordPath(t.f, d.play);
  const forged = fs.readFileSync(path, "utf8").replace('"callId"', '"callid"');
  fs.writeFileSync(path, forged);
  d.run();
  expect(fs.readFileSync(path, "utf8")).toBe(forged);
  expect(gateLine(d.play).text).toContain("acme/spent's signed record of what it spent fails its signature");
  expect(shortLedgerChecks(t.f, "acme")[0]!.fix).toContain(".greenware/spent/acme/spent.json");
});

test("a record this user can't read isn't called forged: gw doctor gives the chmod, and it works", () => {
  const d = draft([39, 20]);
  d.run();
  const path = spentRecordPath(t.f, d.play);
  const before = fs.readFileSync(path);
  for (const closed of [path, dirname(path)]) {
    fs.chmodSync(closed, 0);
    try {
      expect(gateLine(d.play).text).toContain("your user has no permission to read acme/spent's signed record of what it spent, so clients/acme/ledger.jsonl can't be checked against it");
      const fix = shortLedgerChecks(t.f, "acme")[0]!.fix!;
      expect(fix).toStartWith("chmod ");
      expect(Bun.spawnSync(["sh", "-c", fix]).exitCode).toBe(0);
      expect(shortLedger(t.f, loadPlay(t.f, d.play))).toBeNull();
    } finally {
      fs.chmodSync(closed, closed === path ? 0o600 : 0o700);
    }
  }
  expect(fs.readFileSync(path)).toEqual(before);
});

test("where a record can't be written, a call stops before Clay and leaves no unanswered call", async () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "Closed folder", { id: "closed" });
  const create = () => clayx(["workflows", "create", "--name", "Probe"], { factory: t.f, client: loadClient(t.f, "acme"), play, stage: "build", mode: "twin" });
  expect(create().exitCode).toBe(0);
  const folder = dirname(spentRecordPath(t.f, play));
  // The engine's own reads of the workspace are on the ledger too, under no play.
  const calls = () => meterLines(ledger()).filter((l) => l.play === "acme/closed");
  const before = calls();
  fs.chmodSync(folder, 0o500);
  try {
    // The folder and what gives it back, also where the engine stops the play on it.
    const fix = `no permission to use ${folder}. Give it back to your user (chmod u+rwX ${folder}), then run the command again.`;
    expect(create).toThrow(fix);
    const blocked = await advance(t.f, play, { runner: { name: "scripted", runStage: async () => create() } as unknown as ScriptedRunner });
    expect([blocked.status, blocked.statusMessage]).toEqual(["blocked", expect.stringContaining(`${fix} gw logs acme/closed `)]);
    expect(calls()).toEqual(before);
  } finally {
    fs.chmodSync(folder, 0o700);
  }
  expect(create().exitCode).toBe(0);
});
