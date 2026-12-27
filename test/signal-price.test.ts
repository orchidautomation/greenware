import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import catalog from "../src/clay/commands.json" with { type: "json" };
import { planSignals } from "../src/core/credits.ts";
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
 * has no read-only command that returns it), so Gate A says so in one line.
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

const reviewOf = (ref: PlayRef) => gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => ({ ...l, text: l.text.trim() }));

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
  const cost = lines.filter((l) => /\ba run, by the plan\b/.test(l.text));
  expect(cost.map((l) => l.text)).toEqual([expect.stringContaining("about 1,300 credits a month and 40 a run, by the plan. An estimate: Greenware won't stop the play if it costs more")]);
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

test("no figure, format or gap in the cost section can fail Plan (ORCHID-740)", async () => {
  const { dir } = await atGateA();
  const plan = join(dir, "plan.md");
  const text = readFileSync(plan, "utf8");
  const withCost = (body: string | null) => writeFileSync(plan, text.replace(/^## Cost estimate$[\s\S]*?(?=^## )/m, body === null ? "" : `## Cost estimate\n${body}\n\n`));
  for (const body of [
    "Paid steps: one lookup per candidate, up to 25 candidates per account", "", null,
    "Estimate: about nine thousand-ish/run??", "Estimate: 99999 credits/run; 9999999 credits/month",
    "News signal: 12 credits per result, ~40 results/month.", "Signal: Funding — 6 credits per result",
  ]) {
    withCost(body);
    expect([body, validateStage("plan", dir, t.f.config)]).toEqual([body, []]);
  }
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
