import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { advance } from "../src/core/engine.ts";
import { creditLimit } from "../src/core/meter.ts";
import { loadPlay, type PlayRef, refString } from "../src/core/play.ts";
import { testMore } from "../src/core/test-more.ts";
import { sampleSize } from "../src/core/test-sample.ts";
import { metered, type TempFactory } from "./helpers.ts";
import { approved, greedy, runner, type Seen, tested, where } from "./sample-play.ts";

/** ORCHID-799: Verify tests a sample of the source within the play's credits, and says how many of how many. */

setDefaultTimeout(60_000);

let t: TempFactory;
let ref: PlayRef;
afterEach(() => t?.cleanup());

test("on a source of thousands a round may use half the credits, and when all are spent one command goes on with nothing proven lost", async () => {
  ({ t, ref } = await approved(40));
  const seen: Seen[] = [];
  let play = await advance(t.f, ref, { runner: runner(greedy(seen, ["A1", "A3"])), maxSteps: 30 });
  expect(where(play)).toBe("gate_b gate");
  expect(seen).toHaveLength(1);
  expect(seen[0]!.prompt).toContain("The source holds 2,794 people. Test a sample of about 6 real rows, never the whole source.");
  expect(seen[0]!.prompt).toContain("500 credits were left when this round of tests began. It may use 250 of them");
  expect(tested(t.f, play)).toBe(6);
  expect(metered(t.f, ref).credits).toBe(240);
  expect(seen[0]!.refused.at(-1)).toMatchObject({ code: "budget_would_exceed", details: { runsThatFit: 0 } });
  expect(play.statusMessage).toContain("Tested on a sample: 6 of the 2,794 people in the source.");
  expect(play.statusMessage).toContain("Testing stopped at the credits this round of tests could use (240 of 250), with A2, A4 not proven. To test them too and keep what is proven: gw test-more acme/sample-01 ·");

  // Going on uses no build loop, the earlier runs still count, and all that is left is open to it.
  testMore(t.f, ref, { by: "sam" });
  play = await advance(t.f, ref, { runner: runner(greedy(seen, ["A2"])), maxSteps: 30 });
  expect(where(play)).toBe("gate_b gate");
  expect(seen[1]!.prompt).toContain("Proven already on this draft");
  expect(seen[1]!.prompt).toContain("This round of tests may use the 260 credits that were left when it began.");
  expect(play.buildLoops).toBe(0);
  expect(metered(t.f, ref).credits).toBe(480);
  expect(tested(t.f, play)).toBe(12);
  expect(play.statusMessage).toContain("with A4 not proven. To test it too and keep what is proven: gw test-more acme/sample-01 --credits 100 ·");

  // The budget is gone. The command it prints is enough to finish.
  testMore(t.f, ref, { credits: 100, by: "sam" });
  expect(creditLimit(t.f, loadPlay(t.f, ref))).toBe(600);
  play = await advance(t.f, ref, { runner: runner(greedy(seen, ["A4"])), maxSteps: 30 });
  expect(where(play)).toBe("gate_b gate");
  expect(metered(t.f, ref).credits).toBe(600);
  expect(tested(t.f, play)).toBe(15);
  expect(play.statusMessage).not.toContain("not confirmed");
  expect(play.statusMessage).not.toContain("gw test-more");
});

test("half of the credits are still there for the round after a repair, which may use them all", async () => {
  ({ t, ref } = await approved(40));
  const seen: Seen[] = [];
  const first = greedy(seen, ["A1", "A3"], { fails: ["A4"] });
  const second = greedy(seen, ["A1", "A2", "A3", "A4"]);
  const play = await advance(t.f, ref, { runner: runner((ctx) => (seen.length ? second(ctx) : first(ctx))), maxSteps: 30 });
  expect(where(play)).toBe("gate_b gate");
  expect(play.buildLoops).toBe(1);
  expect(seen).toHaveLength(2);
  expect(seen[1]!.prompt).toContain("A run of this play has cost up to 40 credits, so 6 rows cost about 240. This round of tests may use the 260 credits that were left when it began.");
  expect(metered(t.f, ref).credits).toBe(480);
  expect(play.statusMessage).not.toContain("gw test-more");
});

test("cheap runs don't make it test everybody: the number of records has its own limit", async () => {
  ({ t, ref } = await approved(1));
  const seen: Seen[] = [];
  const play = await advance(t.f, ref, { runner: runner(greedy(seen, ["A1", "A3"])), maxSteps: 30 });
  expect(where(play)).toBe("gate_b gate");
  const full = seen[0]!.refused.at(-1)!;
  expect(full.code).toBe("sample_full");
  expect(full.message).toContain("may test 12 different real rows, it has tested 12");
  const most = 12;
  expect(tested(t.f, play)).toBe(most);
  expect(play.statusMessage).toContain(`Tested on a sample: ${most} of the 2,794 people in the source.`);
  expect(play.statusMessage).toContain(`gw test-more ${refString(ref)}`);
  expect(play.statusMessage).not.toContain("--credits");
});

test("a report that drops what was proven is refused, and only a person can go on", async () => {
  ({ t, ref } = await approved(13));
  const seen: Seen[] = [];
  await advance(t.f, ref, { runner: runner(greedy(seen, ["A1", "A3"])), maxSteps: 30 });
  process.env.GW_STAGE = "verify";
  try {
    expect(() => testMore(t.f, ref, {})).toThrow("is a person's to decide");
  } finally {
    delete process.env.GW_STAGE;
  }
  expect(() => testMore(t.f, ref, { credits: 0 })).toThrow("--credits takes a whole number");
  testMore(t.f, ref, { credits: 100, by: "sam" });
  expect(loadPlay(t.f, ref).testCredits).toMatchObject([{ credits: 100, by: "sam" }]);
  const play = await advance(t.f, ref, { runner: runner(greedy(seen, ["A2"], { keep: false })), maxSteps: 30 });
  expect(where(play)).toBe("verify manual");
  expect(play.attempts.flatMap((a) => a.errors).join("\n")).toContain("A1 is proven on this draft already (rows ");
  expect(() => testMore(t.f, ref, {})).not.toThrow();
});

test("the sample grows with the ways through a draft and the checks that sit on them", () => {
  const node = (name: string, from: string[], nodeType = "code") => ({ name, hash: "h", nodeType, from });
  const line = { a: node("Score", ["t"]), b: node("Write", ["a"]) };
  expect(sampleSize(line, ["Write"], 3)).toEqual({ rows: 3, most: 10, branches: [] });
  const fork = { a: node("Fit?", ["t"], "conditional"), b: node("Write", ["a"]), c: node("Hold", ["a"]), d: node("End", ["b", "c"]) };
  // Three rows through the checked way, one through the other, and one on each side of the rule.
  expect(sampleSize(fork, ["Write"], 3)).toEqual({ rows: 6, most: 12, branches: [{ name: "Fit?", to: ["Write", "Hold"] }] });
  expect(sampleSize(fork, ["Write", "Hold"], 3).rows).toBe(8);
  // A check both ways lead to is proven by any row.
  expect(sampleSize(fork, ["End"], 3).rows).toBe(6);
  // A write that only a live run reaches takes no row.
  expect(sampleSize(fork, ["Hold"], 3, ["b"])).toEqual({ rows: 3, most: 10, branches: [] });
});
