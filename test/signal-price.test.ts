import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import catalog from "../src/clay/commands.json" with { type: "json" };
import { planFansOut, planSignals, signalPriceErrors } from "../src/core/credits.ts";
import { advance } from "../src/core/engine.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { validateStage } from "../src/core/validate.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// The scripted run spawns real subprocesses; bun's 5 s default is too tight on a busy machine.
setDefaultTimeout(30_000);

/**
 * GitHub #162 / ORCHID-310: a signal's per-result price is only known once Clay has created the signal (clay 1.23.0
 * has no read-only command that returns it), so Gate A says so in one line and a plan may not state one as fact.
 */

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");

/** A twin play waiting at Gate A, with `costLines` added under plan.md's `## Cost estimate`. */
async function atGateA(costLines = ""): Promise<{ ref: PlayRef; dir: string }> {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "News signal probe", { id: "news" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref).stage).toBe("gate_a");
  const dir = playDir(t.f, ref);
  if (costLines) {
    const path = join(dir, "plan.md");
    writeFileSync(path, readFileSync(path, "utf8").replace(/^## Risks$/m, `${costLines}\n\n## Risks`));
  }
  return { ref, dir };
}

const reviewOf = (ref: PlayRef) => gateReviewLines(t.f, loadPlay(t.f, ref), "A");

test("a plan with a News signal: Gate A shows one line saying its price is unknown until the signal is created", async () => {
  const { ref } = await atGateA("Signal: News — price per result unknown until the signal is created");
  const lines = reviewOf(ref);
  const signal = lines.filter((l) => l.text.startsWith("signal:"));
  expect(signal).toHaveLength(1);
  expect(signal[0]!.tone).toBe("warn");
  const text = signal[0]!.text;
  expect(text).toStartWith("signal: News, price per result unknown until the signal is created");
  // It says where the price is not: in the per-run figure, or metered by the play's ceiling (which caps the play's workflow test runs).
  expect(text).toContain("not in the per-run cost");
  expect(text).toContain(`the ${t.f.config.maxCreditsPerPlay}-credit ceiling doesn't meter it`);
  expect(text).toContain("caps the play's workflow test runs");
  expect(text).toContain("paused");
  // No second figure for the signal: the one cost line is the plan's per-run estimate, unchanged.
  const cost = lines.filter((l) => l.text.startsWith("cost:"));
  expect(cost.map((l) => l.text)).toEqual([`cost: ~40/run planned · 1300/month planned · hard ceiling ${t.f.config.maxCreditsPerPlay} credits for the whole play`]);
  expect(lines.some((l) => /\b(?:6|12) credits?\b/.test(l.text))).toBe(false);
});

test("a plan without a signal: Gate A shows no signal line", async () => {
  const { ref } = await atGateA();
  expect(reviewOf(ref).filter((l) => l.text.startsWith("signal:"))).toEqual([]);
});

test("a plan that only names the signals create command still gets the unknown-price line at Gate A", async () => {
  const { ref } = await atGateA("A person creates the trigger with `gw action acme/news --confirm -- signals create --type JobPost --input signal.json`; price unknown until then.");
  expect(reviewOf(ref).filter((l) => l.text.startsWith("signal:")).map((l) => l.text.split(",")[0])).toEqual(["signal: JobPost"]);
});

test("Plan validation fails a plan that states a signal's price as fact (the 12-credit figure from #162)", async () => {
  const { dir } = await atGateA();
  const plan = join(dir, "plan.md");
  expect(validateStage("plan", dir, t.f.config)).toEqual([]);
  writeFileSync(plan, readFileSync(plan, "utf8").replace(/^## Risks$/m, "News signal: 12 credits per result, ~40 results/month.\n\n## Risks"));
  const errors = validateStage("plan", dir, t.f.config);
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain('plan.md "## Cost estimate": "News signal: 12 credits per result');
  expect(errors[0]).toContain("states a signal's price as fact");
  expect(errors[0]).toContain("Signal: News — price per result unknown until the signal is created");
});

test("signalPriceErrors: a price marked unknown passes; a stated price, a per-result figure or a wrong type fails", () => {
  const cost = (...lines: string[]) => `## Graph\nNews signal at 6 credits/result (graph prose is not the estimate)\n\n## Cost estimate\nEstimate: 2.5 credits/run; 250 credits/month\n\n${lines.join("\n")}\n\n## Risks\n- none\n`;
  expect(signalPriceErrors(cost("Signal: News — price per result unknown until the signal is created"))).toEqual([]);
  expect(signalPriceErrors(cost("- Signal: JobPost, price unknown until created; assume 6/result for the monthly figure"))).toEqual([]);
  expect(signalPriceErrors(cost("Signal: none (the trigger is a saved audience)"))).toEqual([]);
  expect(signalPriceErrors(cost("Similarity ~1 credit/candidate; contacts ~2 credits per account"))).toEqual([]);
  expect(signalPriceErrors(cost("Signal: News — 6 credits per result"))).toHaveLength(1);
  expect(signalPriceErrors(cost("The News signal adds 6/result on top"))).toHaveLength(1);
  expect(signalPriceErrors(cost("Signals cost 0.5 credits each check"))).toHaveLength(1);
  const wrongType = signalPriceErrors(cost("Signal: Funding — price unknown until created"));
  expect(wrongType).toHaveLength(1);
  expect(wrongType[0]).toContain('names signal type "Funding"');
  expect(wrongType[0]).toContain("News");
  expect(signalPriceErrors(cost("Signal: news — price unknown until created"))[0]).toContain("case-sensitive");
});

test("planSignals reads Signal lines and signals create --type, known types only, once each", () => {
  const plan = "## Graph\n`signals create --type News --input x.json`\n`signals create --type=CompanyTopicIntent`\n\n## Cost estimate\nEstimate: 1 credits/run; 30 credits/month\nSignal: News — price per result unknown until the signal is created\nSignal: Funding — unknown\n\n## Risks\n";
  expect(planSignals(plan)).toEqual(["News", "CompanyTopicIntent"]);
  expect(planSignals("## Cost estimate\nEstimate: unknown\n")).toEqual([]);
});

test("the pinned Clay CLI still has no command that prices a signal (revisit ORCHID-310 when one appears)", () => {
  // If a later clay release adds a read-only signal price, Plan should read it instead of saying "unknown".
  const pricing = catalog.commands.filter((c) => /\bsignals?\b/.test(c) && /pric|cost|credit|estimate/.test(c));
  expect(pricing).toEqual([]);
  expect(catalog.commands.filter((c) => /estimate|pric/.test(c))).toEqual(["workflows estimate-credits"]);
});

test("the price of running a signal-triggered play is not the signal's price (ORCHID-604)", () => {
  const cost = (line: string) => `## Cost estimate\n${line}\n\n## Risks\n- none\n`;
  for (const line of ["A signal-triggered run costs 3 credits", "Each signal driven workflow run is 3 credits/result", "signal-based executions: 2 credits each"]) {
    expect(signalPriceErrors(cost(line))).toEqual([]);
  }
  // The signal's own price stays refused, also beside a run figure.
  expect(signalPriceErrors(cost("The signal costs 6 credits per result"))).toHaveLength(1);
  expect(signalPriceErrors(cost("Signal-triggered runs cost 3 credits; the News signal is 6 credits/result"))).toHaveLength(1);
});

test("a plan saying it has no fan-out is not read as fanning out; a bounded fan-out still is (ORCHID-604)", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "fan-out probe", { id: "fan" });
  const fans = (text: string) => {
    writeFileSync(join(playDir(t.f, ref), "plan.md"), `## Graph\n${text}\n`);
    return planFansOut(t.f, ref);
  };
  for (const none of ["No fan-out.", "Fan-out: none", "This graph does not fan out; it has no repeat or map nodes.", "Linear, without fan-out", "no repeat, map, or fork nodes"]) {
    expect(fans(none)).toBe(false);
  }
  for (const some of ["Fan-out over contacts", "No fan-out above 5 contacts", "A repeat node per contact", "nodeType: map", "No fan-out in part one. Then a fan-out over accounts."]) {
    expect(fans(some)).toBe(true);
  }
});
