import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, clayxTestData } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { confirmedChecks, confirmedOpening, earlierInShort } from "../src/core/confirmed.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { failedBefore, failedOnDisk, failedSoFar } from "../src/core/failed-checks.ts";
import * as fsutil from "../src/core/fsutil.ts";
import { decideGate, reopenGate } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { leasePath } from "../src/core/lease.ts";
import { creditLimit } from "../src/core/meter.ts";
import { loadPlay, playDir, type PlayRef, savePlay } from "../src/core/play.ts";
import { type PlayState, Verification } from "../src/core/schemas.ts";
import { testMore } from "../src/core/test-more.ts";
import { verifyRunEvidence } from "../src/core/verify-evidence.ts";
import type { TempFactory } from "./helpers.ts";
import { approved, assumingNothing, greedy, runner, type Seen, type Verifier, where } from "./sample-play.ts";

/** ORCHID-799: what `gw test-more` keeps, and what a person sees before it spends. */

setDefaultTimeout(60_000);

let t: TempFactory;
let ref: PlayRef;
afterEach(() => t?.cleanup());

const file = (name: string) => readFileSync(join(playDir(t.f, ref), name), "utf8");
const report = () => Verification.parse(JSON.parse(file("verification.json")));
const verify = (passes: string[], opts: Verifier = {}, seen: Seen[] = []) => advance(t.f, ref, { runner: runner(greedy(seen, passes, opts)), maxSteps: 30 });
const errors = () => loadPlay(t.f, ref).attempts.flatMap((a) => a.errors).join("\n");
const remove = (rows: string[]) => {
  const gone = clayxTestData({ factory: t.f, client: loadClient(t.f, "acme"), play: ref, stage: "human", mode: "twin" }, { operation: "delete", rows: rows.join(","), confirmed: true }, "sam");
  expect({ exit: gone.exitCode, error: gone.stderr }).toMatchObject({ exit: 0 });
};

test("a row a person required stays required until a report with it was accepted", async () => {
  ({ t, ref } = await approved(13));
  await verify(["A1", "A3"]);
  const row = report().runs[0]!.rowId;
  decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "verify", comment: "test this one again", rows: [row] });
  const stopped = await verify(["A1", "A3"], { cites: 0 });
  expect(where(stopped)).toBe("verify manual");
  expect(errors()).toContain(`Gate feedback requires a fresh test run on row ${row}`);
  testMore(t.f, ref, { credits: 100 });
  expect(loadPlay(t.f, ref).gateFeedback!.rowIds).toEqual([row]);
});

test("from a stopped Verify, what its accepted report proved is kept, and nobody's details stay in the report", async () => {
  ({ t, ref } = await approved(13));
  t.f.config.maxBuildLoops = 0;
  const stopped = await verify(["A1", "A3"], { fails: ["A4"], says: "the row of pat.doe@example.com finished the step" });
  expect(where(stopped)).toBe("verify manual");
  testMore(t.f, ref, { credits: 100 });
  const kept = loadPlay(t.f, ref).gateFeedback!;
  expect(kept.goesOn!.proven.map((x) => x.id)).toEqual(["A1", "A3"]);
  expect(kept.rowIds).toEqual([]);
  expect(report().verdicts[0]!.evidence).toContain("the row of … finished the step");
  for (const name of ["verification.json", "state.json", "events.jsonl"]) expect(file(name)).not.toContain("pat.doe");
  // Verify still gets the words, from the report.
  const seen: Seen[] = [];
  await verify(["A2", "A4"], {}, seen);
  expect(seen[0]!.prompt).toContain("the row of … finished the step");
  expect(errors()).not.toContain("is proven on this draft already");
});

test("a check whose test rows were deleted is no longer called proven, before Verify starts or while it runs", async () => {
  ({ t, ref } = await approved(13));
  await verify(["A1", "A3"]);
  const all = report().runs.map((r) => r.rowId);
  testMore(t.f, ref, { credits: 200 });
  expect(loadPlay(t.f, ref).gateFeedback!.goesOn!.proven).toHaveLength(2);
  // Deleted after the command, and before Verify reads its rows.
  remove([all[0]!]);
  const seen: Seen[] = [];
  let play = await verify([], { keep: false }, seen);
  expect(where(play)).toBe("gate_b gate");
  expect(seen[0]!.prompt).not.toContain(all[0]!);

  // Deleted before the command.
  testMore(t.f, ref, { credits: 200 });
  play = await verify(["A1"], {});
  expect(where(play)).toBe("gate_b gate");
  const [cited] = report().verdicts.find((v) => v.id === "A1")!.rowIds;
  remove([cited!]);
  testMore(t.f, ref, { credits: 200 });
  expect(loadPlay(t.f, ref).gateFeedback!.goesOn!.proven.map((x) => x.id)).not.toContain("A1");
});

test("a check whose rows are deleted while Verify runs may be unverified again", async () => {
  ({ t, ref } = await approved(13));
  await verify(["A1", "A3"]);
  const all = report().runs.map((r) => r.rowId);
  testMore(t.f, ref, { credits: 200 });
  const play = await verify([], { keep: false, first: () => remove([all[0]!]) });
  expect(errors()).not.toContain("is proven on this draft already");
  expect(where(play)).toBe("gate_b gate");
});

test("two calls at once add their credits once, wherever the second one comes in", async () => {
  ({ t, ref } = await approved(13));
  await verify(["A1", "A3"]);
  const limit = creditLimit(t.f, loadPlay(t.f, ref));
  const dir = playDir(t.f, ref);
  const saved = join(t.f.root, "saved-play");
  cpSync(dir, saved, { recursive: true });
  // The other call comes in at the nth moment that this one doesn't hold the play.
  let tried = 0;
  for (let nth = 1; ; nth++, tried++) {
    let free = 0;
    let came = false;
    const other: PlayRef = { client: ref.client, get id() {
      if (!came && !existsSync(leasePath(t.f, ref)) && ++free === nth) {
        came = true;
        testMore(t.f, ref, { credits: 100 });
      }
      return ref.id;
    } } as PlayRef;
    let refused = "";
    try {
      testMore(t.f, other, { credits: 100 });
    } catch (e) {
      refused = (e as Error).message;
    }
    expect({ nth, added: creditLimit(t.f, loadPlay(t.f, ref)) - limit }).toEqual({ nth, added: 100 });
    if (!came) break;
    expect(refused).toContain("verify · ready");
    rmSync(dir, { recursive: true });
    cpSync(saved, dir, { recursive: true });
  }
  expect(tried).toBeGreaterThan(0);
});

test("the command says how much more it may spend, and in which workspace, before it starts", async () => {
  ({ t, ref } = await approved(40));
  await verify(["A1", "A3"]);
  const { clayWorkspaceId } = loadClient(t.f, "acme");
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "test-more", "acme/sample-01", "--credits", "100", "--no-run"], { cwd: t.f.root, env: { ...process.env, GW_CLAY: "twin", GW_RUNNER: "scripted", GW_HOME: t.f.root }, stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text() + await new Response(proc.stderr).text();
  expect(out).toContain("These tests may spend up to 360 more credits in the Clay workspace ");
  expect(out).toContain(clayWorkspaceId!);
});

const NOT_SINCE = "A4 failed in an earlier test, and no test on real records has shown it working since.";
/** With its command, which carries credits when a limit ended the tests. */
const FAILED = expect.stringMatching(new RegExp(`^${NOT_SINCE.replaceAll(".", "\\.")} To test again: gw test-more acme/sample-01(?: --credits \\d+)?$`));
/** Verify stopped, because A4 failed and no build loop is left. */
const stoppedOnA4 = async () => {
  t?.cleanup();
  ({ t, ref } = await approved(13));
  t.f.config.maxBuildLoops = 0;
  expect(where(await verify(["A1", "A3"], { fails: ["A4"], says: "the row of pat.doe@example.com finished the step" }))).toBe("verify manual");
};

test("a check that failed is still said to have failed at Gate B when a later report only calls it unproven, until a run proves it", async () => {
  // A retry goes on in the same round, which has no rows left to run here: its report proves nothing new.
  for (const [goOn, passes] of [[() => testMore(t.f, ref, { credits: 100 }), ["A1", "A3"]], [() => resetForRetry(t.f, ref), []]] as [() => void, string[]][]) {
    await stoppedOnA4();
    goOn();
    const seen: Seen[] = [];
    let play = await verify(passes, {}, seen);
    expect([where(play), report().verdicts.find((v) => v.id === "A4")!.status]).toEqual(["gate_b gate", "unverified"]);
    expect(seen[0]!.prompt).toContain("## Failed in an earlier test\n\nA4 failed");
    expect(confirmedOpening(t.f, play)).toContainEqual(FAILED);
    expect(play.statusMessage).toContain(NOT_SINCE);
    expect(earlierInShort(confirmedChecks(t.f, play)!)).toEqual(["A4 failed in an earlier test and isn't proven on real records since"]);
    expect(file("state.json")).not.toContain("pat.doe");
    // Once more without a proof: it stays. With one: it is gone.
    testMore(t.f, ref, { credits: 100 });
    play = await verify(["A1", "A3"]);
    expect(confirmedOpening(t.f, play)).toContainEqual(FAILED);
    testMore(t.f, ref, { credits: 100 });
    play = await assumingNothing(() => verify(["A1", "A3", "A4"]));
    expect([where(play), play.failedChecks]).toEqual(["gate_b gate", []]);
    expect(confirmedOpening(t.f, play).join(" ")).not.toContain("A4 failed");
  }
}, 180_000);

test("a check that failed stays on record when gw is killed as Verify's report is accepted", async () => {
  ({ t, ref } = await approved(13));
  t.f.config.maxBuildLoops = 0;
  // Killed right after the write that says Verify succeeded: nothing is written any more.
  const real = fsutil.writeAtomic;
  let dead = false;
  const write = spyOn(fsutil, "writeAtomic").mockImplementation((path, text, ...rest) => {
    if (dead) throw new Error("killed");
    real(path, text, ...rest);
    const last = path === join(playDir(t.f, ref), "state.json") ? JSON.parse(String(text)).attempts.at(-1) : undefined;
    dead = last?.stage === "verify" && last.outcome === "success";
  });
  await verify(["A1", "A3"], { fails: ["A4"] }).catch(() => {});
  write.mockRestore();
  expect([dead, loadPlay(t.f, ref).status, report().verdicts.find((v) => v.id === "A4")!.status]).toEqual([true, "running", "failed"]);
  resetForRetry(t.f, ref);
  const play = await verify([]);
  expect([where(play), report().verdicts.find((v) => v.id === "A4")!.status]).toEqual(["gate_b gate", "unverified"]);
  expect(confirmedOpening(t.f, play)).toContainEqual(FAILED);
});

test("a check that failed under an older gw, which kept no record of it, is on record before Verify's next report", async () => {
  for (const goOn of [() => testMore(t.f, ref, { credits: 100 }), () => resetForRetry(t.f, ref)]) {
    await stoppedOnA4();
    const { failedChecks, ...older } = loadPlay(t.f, ref);
    expect(failedChecks!.map((x) => x.id)).toEqual(["A4"]);
    savePlay(t.f, older);
    goOn();
    const seen: Seen[] = [];
    const play = await verify([], {}, seen);
    expect(where(play)).toBe("gate_b gate");
    expect(seen[0]!.prompt).toContain("## Failed in an earlier test\n\nA4 failed");
    expect(confirmedOpening(t.f, play)).toContainEqual(FAILED);
  }
  // A report on a plan that was replaced since was about other checks, and none was accepted where no Verify succeeded.
  const { failedChecks: _, ...play } = loadPlay(t.f, ref);
  const last = play.attempts.filter((a) => a.stage === "verify").at(-1)!;
  const at = (ms: number) => new Date(Date.parse(last.startedAt) + ms).toISOString();
  expect(failedOnDisk(t.f, play, at(1000))).toBeUndefined();
  expect(failedOnDisk(t.f, { ...play, attempts: play.attempts.filter((a) => a.stage !== "verify") }, at(-1000))).toBeUndefined();
  expect(failedOnDisk(t.f, { ...play, failedChecks: [] }, at(-1000))).toEqual([]);
}, 120_000);

/** The play as an older gw left it: no record of what failed. */
const olderGw = (change: (play: PlayState) => PlayState = (p) => p) => {
  const { failedChecks: _, ...older } = loadPlay(t.f, ref);
  savePlay(t.f, change(older));
};
const UNREAD = "Greenware can't read what an earlier test found of ";
const verdict4 = (change: object) => writeFileSync(join(playDir(t.f, ref), "verification.json"), JSON.stringify({ ...report(), verdicts: report().verdicts.map((v) => (v.id === "A4" ? { id: "A4", rowIds: [], evidence: "x", ...change } : v)) }));

test("an older gw's report that was edited, or is gone, never reads as nothing failed", async () => {
  for (const spoil of [() => verdict4({ status: "unverified" }), () => rmSync(join(playDir(t.f, ref), "verification.json"))]) {
    await stoppedOnA4();
    olderGw();
    spoil();
    resetForRetry(t.f, ref);
    const seen: Seen[] = [];
    const play = await verify([], {}, seen);
    expect(where(play)).toBe("gate_b gate");
    expect(seen[0]!.prompt).toContain("## Failed in an earlier test\n\nWhat an earlier test found of A1");
    const said = confirmedOpening(t.f, play).find((l) => l.startsWith(UNREAD))!;
    expect(said).toMatch(/A4, so any of them may have failed in it\. No test on real records has shown them working since\. To test again: gw test-more acme\/sample-01( --credits \d+)?$/);
    expect(play.statusMessage).toContain(said);
    expect(earlierInShort(confirmedChecks(t.f, play)!).join()).toMatch(/^what an earlier test found of A1.*A4 can't be read$/);
  }
}, 120_000);

test("an older gw's failure is kept in the write that opens Verify's attempt, and past an attempt that was blocked or killed", async () => {
  await stoppedOnA4();
  olderGw();
  resetForRetry(t.f, ref);
  const write = spyOn(fsutil, "writeAtomic");
  let opened: PlayState | undefined;
  try {
    await verify([]);
    opened = write.mock.calls.filter(([path]) => path === join(playDir(t.f, ref), "state.json")).map(([, text]) => JSON.parse(String(text)) as PlayState).find((p) => p.stage === "verify" && p.attempts.at(-1)!.outcome === undefined);
  } finally {
    write.mockRestore();
  }
  expect(opened!.failedChecks!.map((x) => x.id)).toEqual(["A4"]);
  for (const outcome of ["blocked", "interrupted"] as const) {
    await stoppedOnA4();
    olderGw((p) => ({ ...p, attempts: [...p.attempts, { ...p.attempts.at(-1)!, attempt: 9, outcome }] }));
    const play = loadPlay(t.f, ref);
    expect([outcome, failedOnDisk(t.f, play, play.attempts[0]!.startedAt)!.map((x) => x.id)]).toEqual([outcome, ["A4"]]);
    // Killed while its agent worked, that attempt had taken the report's hash away: what it calls failed still counts.
    const cut = failedOnDisk(t.f, { ...play, verifiedReportHash: undefined }, play.attempts[0]!.startedAt)!;
    expect(cut.find((x) => x.id === "A4")!.unread).toBeUndefined();
    expect(cut.filter((x) => x.unread).map((x) => x.id)).toContain("A1");
  }
}, 120_000);

test("a check of the draft that failed on three real rows is still said to have failed when a retry reads the same draft and passes it", async () => {
  ({ t, ref } = await approved(13, [], "A4"));
  t.f.config.maxBuildLoops = 0;
  expect(where(await verify(["A1", "A3"], { fails: ["A4"], failedOn: 3 }))).toBe("verify manual");
  const failedOn = report().runs.slice(0, 3);
  expect(report().verdicts.find((v) => v.id === "A4")!.rowIds).toEqual(failedOn.map((r) => r.rowId));
  const draft = JSON.parse(file("snapshot.json")).draftNodes;
  resetForRetry(t.f, ref);
  const play = await verify([], { reads: ["A4"] });
  expect([where(play), report().verdicts.find((v) => v.id === "A4")!.status, JSON.parse(file("snapshot.json")).draftNodes]).toEqual(["gate_b gate", "passed", draft]);
  expect(confirmedChecks(t.f, play)!.by.graph).toContain("A4");
  expect(confirmedOpening(t.f, play)).toContainEqual(FAILED);
  expect(play.statusMessage).toContain(NOT_SINCE);
  // Citing the rows it failed on, with no new run, shows nothing new either, whatever its report says of itself.
  verdict4({ status: "passed", nodeId: report().verdicts.find((v) => v.id === "A4")!.nodeId, rowIds: failedOn.map((r) => r.rowId), confirmedBy: "graph", onRecords: true });
  writeFileSync(join(playDir(t.f, ref), "verification.json"), JSON.stringify({ ...report(), runs: failedOn }));
  expect(await assumingNothing(() => verifyRunEvidence(t.f, play))).toEqual([]);
  expect(failedSoFar(t.f, play).map((x) => x.id)).toEqual(["A4"]);
  // New runs on real records do, but not when a simulated search on the way made up its answer.
  testMore(t.f, ref, { credits: 100 });
  expect((await verify(["A1", "A3", "A4"])).failedChecks!.map((x) => x.id)).toEqual(["A4"]);
  testMore(t.f, ref, { credits: 100 });
  const proven = await assumingNothing(() => verify(["A1", "A3", "A4"], { keep: false }));
  expect(confirmedChecks(t.f, proven)!.by.graph).toContain("A4");
  expect(proven.failedChecks).toEqual([]);
}, 180_000);

test("a failure on real records is cleared only by new runs that got through the check's step themselves", async () => {
  type Run = { runId: string; rowId: string };
  const again = (rows: Run[]): NonNullable<Verifier["cite"]> => (o, workflowId) => rows.flatMap(({ rowId }) => {
    const call = clayx(["workflows", "test-data", "run", workflowId, "--rows", rowId], o);
    expect({ exit: call.exitCode, error: call.stderr }).toMatchObject({ exit: 0 });
    return (call.json as { runs: { rowId: string; workflowRunId: string }[] }).runs.map((r) => ({ runId: r.workflowRunId, rowId: r.rowId }));
  });
  // A3 is proven by records only, A4 by the draft too.
  for (const id of ["A3", "A4"]) {
    t?.cleanup();
    ({ t, ref } = await approved(13, [], "A4"));
    t.f.config.maxBuildLoops = 0;
    expect(where(await verify(["A1"], { fails: [id], failedOn: 3 }))).toBe("verify manual");
    const old = report().runs.slice(0, 3);
    const left = async (cite: NonNullable<Verifier["cite"]>) => {
      const play = await assumingNothing(() => verify([id], { cite, seed: false, keep: false }));
      expect([where(play), report().verdicts.find((v) => v.id === id)!.status]).toEqual(["gate_b gate", "passed"]);
      return [play.failedChecks!.map((x) => x.id), report().verdicts.find((v) => v.id === id)!.onRecords];
    };
    // It runs nothing, and passes the check on the rows and runs it failed on: after a retry, and after gw test-more.
    resetForRetry(t.f, ref);
    expect([id, ...await left(() => old)]).toEqual([id, [id], undefined]);
    testMore(t.f, ref, { credits: 200 });
    expect([id, ...await left(() => old)]).toEqual([id, [id], undefined]);
    // New runs of the same rows that all stop after the first step, cited with the old ones that got through: they fail at the next one, or they finish without it.
    let stopped: Run[] = [];
    let fails = true;
    const exec = ClayTwin.prototype.exec;
    ClayTwin.prototype.exec = function (this: ClayTwin, ...a: Parameters<typeof exec>) {
      const r = exec.call(this, ...a);
      if (!r || r.exitCode || a[0].slice(0, 3).join(" ") !== "workflows runs get" || !stopped.some((x) => a[0].includes(x.runId))) return r;
      const run = JSON.parse(r.stdout);
      if (!run.nodes) return r;
      const [first, second] = run.nodes;
      return { ...r, stdout: JSON.stringify(fails ? { ...run, status: "failed", error: "no answer", nodes: [first, { ...second, status: "failed", errors: ["no answer"] }] } : { ...run, nodes: [first] }) };
    } as typeof exec;
    try {
      for (fails of [true, false]) {
        testMore(t.f, ref, { credits: 200 });
        expect([id, fails, ...await left((o, wf) => [...old, ...(stopped = again(old)(o, wf))])]).toEqual([id, fails, [id], undefined]);
        expect(stopped).toHaveLength(3);
      }
    } finally {
      ClayTwin.prototype.exec = exec;
    }
    // Two rows are too few, however often each is cited.
    testMore(t.f, ref, { credits: 200 });
    expect([id, ...await left((o, wf) => [...old, ...again(old.slice(0, 2))(o, wf), ...again(old.slice(0, 1))(o, wf)])]).toEqual([id, [id], undefined]);
    testMore(t.f, ref, { credits: 200 });
    expect([id, ...await left(again(old))]).toEqual([id, [], true]);
  }
}, 240_000);

test("a check keeps its earlier failure under a new number, and is tested again, never told as proven", async () => {
  ({ t, ref } = await approved(13, [], "A4"));
  t.f.config.maxBuildLoops = 0;
  await verify(["A1", "A3"], { fails: ["A4"], failedOn: 3 });
  resetForRetry(t.f, ref);
  const play = await verify([], { reads: ["A4"] });
  // Told to test it again, so never also that it is proven and stays as it is.
  testMore(t.f, ref, { credits: 100 });
  expect(loadPlay(t.f, ref).gateFeedback!.goesOn!.proven.map((x) => x.id)).not.toContain("A4");
  const contract = JSON.parse(file("contract.json"));
  const plan = (assertions: { id: string; statement: string }[]) => {
    writeFileSync(join(playDir(t.f, ref), "contract.json"), JSON.stringify({ ...contract, assertions }));
    return failedBefore(t.f, play);
  };
  const [a4] = contract.assertions.filter((a: { id: string }) => a.id === "A4");
  const rest = contract.assertions.filter((a: { id: string }) => a.id !== "A4");
  expect(plan([...rest, { ...a4, id: "A5" }])).toEqual(["A5"]);
  expect(plan([...rest, { ...a4, statement: "Something else" }, { ...a4, id: "A5" }])).toEqual(["A5"]);
  expect(failedSoFar(t.f, play).map((x) => x.id)).toEqual(["A5"]);
  // Its number alone says nothing, and a second check with the same words didn't fail.
  expect(plan([...rest, { ...a4, statement: "Something else" }])).toEqual([]);
  expect(plan([...rest, a4, { ...a4, id: "A5" }])).toEqual(["A4"]);
}, 120_000);

test("an older gw's report that is still there is read: after its rejection, and after Build recorded a new draft", async () => {
  await stoppedOnA4();
  const { failedChecks: _, ...play } = loadPlay(t.f, ref);
  const at = play.attempts[0]!.startedAt;
  const found = (p: PlayState) => failedOnDisk(t.f, p, at)!.map((x) => [x.id, x.unread]);
  expect(found({ ...play, verifiedReportHash: undefined })).toEqual([["A4", undefined]]);
  const { mac: _mac, ...snap } = JSON.parse(file("snapshot.json"));
  const saved = (takenAt: string) => {
    const next = { ...snap, snapshotId: "snap_new", takenAt };
    writeFileSync(join(playDir(t.f, ref), "snapshot.json"), JSON.stringify(signRecord(t.f.root, next)));
    savePlay(t.f, { ...play, builtDraft: { workflowId: next.workflowId, snapshotId: next.snapshotId, takenAt } });
  };
  saved(new Date(Date.now() + 60_000).toISOString());
  expect(found(play)).toEqual([["A4", undefined]]);
  // The same draft as Verify read, so it is the report that was changed.
  saved(snap.takenAt);
  expect(found(play)).toContainEqual(["A1", true]);
  expect(found(play)).toContainEqual(["A4", undefined]);
}, 120_000);

test("a rejection or a reopened plan reads an older gw's report before it lets go of it", async () => {
  ({ t, ref } = await approved(13));
  expect(where(await verify(["A1", "A3"]))).toBe("gate_b gate");
  olderGw();
  decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "verify", comment: "test the scoring step once more" });
  // Nothing failed in it, and it was still the accepted one: nothing is left to say, and nothing is called unreadable.
  expect(loadPlay(t.f, ref).failedChecks).toEqual([]);
  await stoppedOnA4();
  olderGw();
  reopenGate(t.f, ref, { gate: "A", comment: "send the matches to the owners instead" });
  expect(loadPlay(t.f, ref).failedChecks!.map((x) => [x.id, x.unread])).toEqual([["A4", undefined]]);
}, 120_000);

test("a failure seen on real records isn't cleared by reading the same draft, nor by reading another one", async () => {
  await stoppedOnA4();
  // A check of the draft itself, as its contract tool says, that failed on three real rows.
  const contract = JSON.parse(file("contract.json"));
  writeFileSync(join(playDir(t.f, ref), "contract.json"), JSON.stringify({ ...contract, assertions: contract.assertions.map((a: { id: string }) => (a.id === "A4" ? { ...a, kind: "deterministic", tool: "workflows graph get" } : a)) }));
  const [before, rows] = [{ ...loadPlay(t.f, ref), failedChecks: [] }, report().runs.slice(0, 3)];
  const failed = (verdict: object) => { verdict4({ status: "failed", ...verdict }); return { ...before, failedChecks: failedSoFar(t.f, before) }; };
  const read = (play: PlayState) => { verdict4({ status: "passed", confirmedBy: "graph" }); return failedSoFar(t.f, play).map((x) => x.id); };
  const rebuilt = () => {
    const snap = JSON.parse(file("snapshot.json"));
    const [id, node] = Object.entries<{ hash: string }>(snap.draftNodes)[0]!;
    const { mac: _, ...body } = { ...snap, draftNodes: { ...snap.draftNodes, [id]: { ...node, hash: `${node.hash}0` } } };
    writeFileSync(join(playDir(t.f, ref), "snapshot.json"), JSON.stringify(signRecord(t.f.root, body)));
  };
  const saved = file("snapshot.json");
  const onRows = failed({ rowIds: rows.map((r) => r.rowId) });
  const inRun = failed({ evidence: `the step stopped in ${rows[0]!.runId}` });
  const onDraft = failed({ evidence: "the graph has no such step" });
  // One kept before gw said what showed it counts as seen on records.
  const older = { ...before, failedChecks: onDraft.failedChecks.map(({ id, asks }) => ({ id, asks })) };
  expect([onRows, inRun, onDraft, older].map(read)).toEqual([["A4"], ["A4"], ["A4"], ["A4"]]);
  rebuilt();
  expect([onRows, inRun, onDraft, older].map(read)).toEqual([["A4"], ["A4"], [], ["A4"]]);
  // Once seen on records, a later failure that only reads the draft doesn't make it less.
  writeFileSync(join(playDir(t.f, ref), "snapshot.json"), saved);
  verdict4({ status: "failed", evidence: "the graph has no such step" });
  const again = { ...onRows, failedChecks: failedSoFar(t.f, onRows) };
  rebuilt();
  expect(read(again)).toEqual(["A4"]);
  // Resting on real records says nothing of when they ran. Only what the engine found of their new runs clears any of them.
  verdict4({ status: "passed", confirmedBy: "records" });
  expect([onRows, inRun, onDraft, older].map((p) => failedSoFar(t.f, p).length)).toEqual([1, 1, 1, 1]);
  verdict4({ status: "passed", confirmedBy: "records", onRecords: true });
  expect([onRows, inRun, onDraft, older].map((p) => failedSoFar(t.f, p))).toEqual([[], [], [], []]);
}, 120_000);

test("only real records clear a failure that was seen on them", async () => {
  await stoppedOnA4();
  const play = loadPlay(t.f, ref);
  const with4 = (verdict: object) => {
    writeFileSync(join(playDir(t.f, ref), "verification.json"), JSON.stringify({ ...report(), verdicts: report().verdicts.map((v) => (v.id === "A4" ? { id: "A4", rowIds: [], evidence: "x", ...verdict } : v)) }));
    return failedSoFar(t.f, play).map((x) => x.id);
  };
  for (const verdict of [{ status: "step_tested" }, { status: "unverified" }, { status: "failed" }, { status: "passed", unread: "its runs are gone" }, ...["file", "copied", "made_events"].map((confirmedBy) => ({ status: "passed", confirmedBy })), { status: "passed", confirmedBy: "records", assumptions: ["the step's answer"] }]) {
    expect(`${JSON.stringify(verdict)} ${with4(verdict)}`).toEqual(`${JSON.stringify(verdict)} A4`);
    // Whatever the check rests on now, the person hears that it failed; once it fails again, that is what they hear.
    expect([verdict, confirmedOpening(t.f, play).some((l) => l.startsWith(NOT_SINCE))]).toEqual([verdict, verdict.status !== "failed"]);
  }
  for (const confirmedBy of ["graph", "records"]) expect([confirmedBy, with4({ status: "passed", confirmedBy }), with4({ status: "passed", confirmedBy, onRecords: true })]).toEqual([confirmedBy, ["A4"], []]);
});

test("from Gate B, the play is saved once: at no moment does it say it waits at a gate it has left", async () => {
  ({ t, ref } = await approved(13));
  await verify(["A1", "A3"]);
  const states = new Set<string>();
  const look: PlayRef = { client: ref.client, get id() {
    const { stage, status } = JSON.parse(file("state.json"));
    states.add(`${stage} ${status}`);
    return ref.id;
  } } as PlayRef;
  const write = spyOn(fsutil, "writeAtomic");
  try {
    testMore(t.f, look, { credits: 100 });
    for (const [path, text] of write.mock.calls) if (String(path).endsWith("state.json")) { const { stage, status } = JSON.parse(String(text)); states.add(`${stage} ${status}`); }
  } finally {
    write.mockRestore();
  }
  expect([...states].sort()).toEqual(["gate_b gate", "verify ready"]);
});

test("from a stopped Verify, the play is saved once too, with its credits, and the history tells of them only after that", async () => {
  await stoppedOnA4();
  savePlay(t.f, { ...loadPlay(t.f, ref), died: { stage: "verify", times: 1, paid: 0 } });
  const write = spyOn(fsutil, "writeAtomic");
  let saves: string[] = [];
  let noted = "";
  try {
    testMore(t.f, ref, { credits: 100 });
    saves = write.mock.calls.filter(([path]) => String(path).endsWith("state.json")).map(([, text]) => String(text));
    noted = file("events.jsonl").trim().split("\n").at(-1)!;
  } finally {
    write.mockRestore();
  }
  expect(saves.map((x) => JSON.parse(x)).map(({ stage, status, testCredits, died }) => ({ stage, status, credits: testCredits.at(-1).credits, died }))).toEqual([{ stage: "verify", status: "ready", credits: 100, died: undefined }]);
  expect(JSON.parse(noted).data).toMatchObject({ testMore: { credits: 100 } });
  // Cut off at that save: no credits, and no word of them.
  const events = file("events.jsonl");
  await stoppedOnA4();
  const cut = spyOn(fsutil, "writeAtomic").mockImplementation(() => { throw new Error("killed"); });
  try {
    expect(() => testMore(t.f, ref, { credits: 100 })).toThrow("killed");
  } finally {
    cut.mockRestore();
  }
  expect(events).toContain("testMore");
  expect(file("events.jsonl")).not.toContain("testMore");
}, 120_000);
