import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { clayxTestData } from "../src/clay/clayx.ts";
import { confirmedChecks, confirmedInShort, confirmedOpening } from "../src/core/confirmed.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import * as fsutil from "../src/core/fsutil.ts";
import { decideGate } from "../src/core/gates.ts";
import { leasePath } from "../src/core/lease.ts";
import { creditLimit } from "../src/core/meter.ts";
import { loadPlay, playDir, type PlayRef } from "../src/core/play.ts";
import { Verification } from "../src/core/schemas.ts";
import { testMore } from "../src/core/test-more.ts";
import type { TempFactory } from "./helpers.ts";
import { approved, greedy, runner, type Seen, type Verifier, where } from "./sample-play.ts";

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

test("from a stopped Verify, what its accepted report proved is kept, and nobody's details leave the report", async () => {
  ({ t, ref } = await approved(13));
  t.f.config.maxBuildLoops = 0;
  const stopped = await verify(["A1", "A3"], { fails: ["A4"], says: "the row of pat.doe@example.com finished the step" });
  expect(where(stopped)).toBe("verify manual");
  testMore(t.f, ref, { credits: 100 });
  const kept = loadPlay(t.f, ref).gateFeedback!;
  expect(kept.goesOn!.proven.map((x) => x.id)).toEqual(["A1", "A3"]);
  expect(kept.rowIds).toEqual([]);
  expect(report().verdicts[0]!.evidence).toContain("pat.doe@example.com");
  for (const name of ["state.json", "events.jsonl"]) expect(file(name)).not.toContain("pat.doe");
  // Verify still gets the words, from the report.
  const seen: Seen[] = [];
  await verify(["A2", "A4"], {}, seen);
  expect(seen[0]!.prompt).toContain("the row of pat.doe@example.com finished the step");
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

test("a check that failed is still said to have failed at Gate B when a later report only calls it unproven, until a run proves it", async () => {
  const FAILED = "A4 failed in an earlier test, and no test has shown it working since.";
  // A retry goes on in the same round, which has no rows left to run here: its report proves nothing new.
  for (const [goOn, passes] of [[() => testMore(t.f, ref, { credits: 100 }), ["A1", "A3"]], [() => resetForRetry(t.f, ref), []]] as [() => void, string[]][]) {
    t?.cleanup();
    ({ t, ref } = await approved(13));
    t.f.config.maxBuildLoops = 0;
    expect(where(await verify(["A1", "A3"], { fails: ["A4"], says: "the row of pat.doe@example.com finished the step" }))).toBe("verify manual");
    goOn();
    const seen: Seen[] = [];
    let play = await verify(passes, {}, seen);
    expect([where(play), report().verdicts.find((v) => v.id === "A4")!.status]).toEqual(["gate_b gate", "unverified"]);
    expect(seen[0]!.prompt).toContain("## Failed in an earlier test\n\nA4 failed");
    expect(confirmedOpening(t.f, play)).toContain(FAILED);
    expect(play.statusMessage).toContain(FAILED);
    expect(confirmedInShort(confirmedChecks(t.f, play)!)).toContain("1 check failed in an earlier test and isn't proven since");
    expect(file("state.json")).not.toContain("pat.doe");
    // Once more without a proof: it stays. With one: it is gone.
    testMore(t.f, ref, { credits: 100 });
    play = await verify(["A1", "A3"]);
    expect(confirmedOpening(t.f, play)).toContain(FAILED);
    testMore(t.f, ref, { credits: 100 });
    play = await verify(["A1", "A3", "A4"]);
    expect([where(play), play.failedChecks]).toEqual(["gate_b gate", undefined]);
    expect(confirmedOpening(t.f, play).join(" ")).not.toContain("A4 failed");
  }
}, 180_000);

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
