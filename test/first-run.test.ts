/**
 * What publishing starts, and three costs by their names (ORCHID-799): a weekly play whose trigger starts in 2099 says at
 * Gate B that nothing starts, once, and never more than its settings say.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TRIGGER_TYPES } from "../src/clay/triggers.ts";
import type { CreditEstimate } from "../src/core/credits.ts";
import { firstRun, nothingBefore, publishStarts } from "../src/core/first-run.ts";
import { type BlockLine, blockLines, buildGateBlock, type GateAFacts, type GateBFacts, gateWarnings } from "../src/core/gate-block.ts";
import { runCost } from "../src/core/run-cost.ts";

const NOW = new Date("2026-12-27T12:00:00Z");
const weekly = (startDate: unknown) => ({ recurrenceType: "simple", value: { periodUnit: "weekly", startDate, timezone: "America/New_York" } });
const saved = (name: string) => (JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "gate-block", `${name}.json`), "utf8")) as { facts: GateAFacts | GateBFacts }).facts;
const text = (lines: readonly BlockLine[]) => lines.map((l) => l.text).join("\n");

describe("what publishing starts, by the triggers' settings", () => {
  const says = (...of: [string, unknown?][]) => publishStarts(of.map(([type, schedule]) => firstRun(type, schedule, NOW)));
  test("a start date ahead: nothing until then, what would start it earlier, and that a far one is untested", () => {
    expect(says(["audience_scheduled", weekly("2099-01-05T09:00:00")])).toEqual({ sure: true, text: "Publishing starts nothing, by its trigger's settings: the first run would be on 2099-01-05 (America/New_York) or later. What would start it earlier: changing that date in Clay and publishing, or running it by hand. That is what the setting says; Greenware hasn't tested how Clay treats a start date this far ahead" });
    const near = says(["audience_scheduled", weekly("2027-01-04")])!;
    expect(near.text).toContain("the first run would be on 2027-01-04");
    expect(near.text).not.toContain("hasn't tested");
  });
  test("one that has passed, is within a day, is missing or can't be read is never said to start nothing", () => {
    for (const start of ["2026-12-01T09:00:00", "2026-12-27", "2026-12-28T09:00:00", undefined, "", "next year", "2099", 4070908800, "2099-13-45", null]) expect([start, says(["audience_scheduled", weekly(start)])!.text]).toEqual([start, expect.not.stringContaining("starts nothing")]);
    expect(says(["audience_scheduled", null])).toEqual({ sure: false, text: "Publishing turns it on: Greenware can't tell from its trigger's settings when the first run would be, so it may start at once" });
    expect(says(["audience_scheduled", weekly("2026-12-01")])!.sure).toBe(true);
  });
  test("with a second trigger that something else starts, a far date holds nothing back", () => {
    const both = says(["audience_scheduled", weekly("2099-01-05")], ["webhook"])!;
    expect(both.text).toBe("Publishing turns it on: it runs from then on (webhook: one run per POST); its schedule starts on 2099-01-05 (America/New_York)");
    expect(says(["audience_scheduled", weekly("2099-01-05")], ["brand_new_type"])!.sure).toBe(false);
  });
  test("every trigger type Clay has is one of: a schedule, a person, or something from outside", () => {
    for (const type of TRIGGER_TYPES) expect([type, says([type, weekly("2099-01-05")])!.sure]).toEqual([type, true]);
    expect(says(["manual"])!.text).toBe("Publishing starts nothing, by its trigger's settings: a person starts each run");
    expect(says()).toBeNull();
    expect(nothingBefore([])).toBeNull();
    expect(nothingBefore([firstRun("webhook", null, NOW), firstRun("scheduled", weekly("2099-01-05"), NOW)])).toBeNull();
    expect(nothingBefore([firstRun("scheduled", weekly("2099-02-01"), NOW), firstRun("scheduled", weekly("2099-01-05"), NOW)])).toBe("2099-01-05 (America/New_York)");
  });
});

/** The rehearsal's play at Gate B: 38 people of 8 customers, 11.7 credits each, weekly, from 2099. */
function rehearsal(change: (x: GateBFacts) => void = () => {}) {
  const x = structuredClone(saved("small.B")) as GateBFacts;
  const schedule = weekly("2099-01-05T09:00:00");
  Object.assign(x, {
    starting: [firstRun("audience_scheduled", schedule, NOW)],
    people: [{ name: '"Champions"', kind: "contacts", now: 38, expected: "~40" }],
    sources: [{ name: "Qualifying customers", kind: "accounts", now: 8, expected: "~8. Each run counts the qualifying customers for free before any paid step" }],
    measured: { total: 11.7, perMonth: 1872, volume: 160 },
    starts: { planned: [{ name: "c", type: "audience_scheduled", says: 'audience_scheduled, weekly, segment "Champions"', on: { ids: ["a1"], label: "Champions" } }], built: [{ id: "t1", name: "c", type: "audience_scheduled", on: { id: "a1", label: '"Champions" (a1)' }, schedule, numbers: [] }] },
  });
  x.cost!.measured = "11.7 credits (8 data + 3.7 action), the mean of 3 completed test runs; about 1872 credits a month at the plan's 160 runs a month";
  x.report.goLive!.triggers = [{ id: "t1", type: "audience_scheduled", audience: "Champions (a1)", schedule: "weekly from 2099-01-05T09:00:00 (America/New_York)", batch: null, endDate: null }];
  change(x);
  const b = buildGateBlock(x);
  return { b, at: (id: string) => b.sections.find((s) => s.id === id)?.lines ?? [] };
}

describe("Gate B of a play that stays off until a person turns it on", () => {
  test("says once that publishing starts nothing, and an agent hears it", () => {
    const { b, at } = rehearsal();
    expect([at("acts")[0]!.severity, at("acts")[0]!.text.slice(0, 90)]).toEqual(["info", "Publishing starts nothing, by its trigger's settings: the first run would be on 2099-01-05"]);
    expect(blockLines(b).map((l) => l.text).join("\n").match(/Publishing (?:starts|turns)/g)).toHaveLength(1);
    expect(gateWarnings(b).join("\n")).toContain("Publishing starts nothing");
  });
  test("a trigger whose settings don't say is marked, once", () => {
    const { b, at } = rehearsal((x) => { x.starting = [firstRun("audience_scheduled", null, NOW)]; });
    expect(at("acts")[0]).toMatchObject({ severity: "warn", text: expect.stringContaining("Greenware can't tell") });
    const same = rehearsal((x) => { x.starting = [firstRun("audience_scheduled", null, NOW)]; x.starts!.built[0]!.schedule = null; });
    expect(same.at("acts")[0]!.severity).toBe("info");
    expect(same.at("does").some((l) => l.severity === "warn" && l.text.includes("the draft has no schedule"))).toBe(true);
    expect(b.gate).toBe("B");
  });
  test("three costs by name: testing, one pass, a month; and what a run is", () => {
    expect(rehearsal().at("cost").slice(0, 3).map((l) => l.text)).toEqual([
      "Testing, once: used 42 of 500 credits. The limit covers all of this play's tests",
      "One scheduled pass: about 445 credits, for the 38 people it takes now. One record through the workflow, a run, costs 11.7 credits (8 data + 3.7 action), the mean of 3 completed test runs",
      "A month, once it is on: about 1,932 credits, every week for the 38 people it reaches now. The plan's own number, for about 40: 1872 credits a month at the plan's 160 runs a month",
    ]);
  });
  test("a cost that isn't known is said in words", () => {
    const none = text(rehearsal((x) => { x.measured = null; x.cost!.measured = "not measured (no whole test run of this draft has completed)"; }).at("cost"));
    expect(none).toContain("One scheduled pass: not known, because no whole test run of this draft has completed\nA month, once it is on: not known");
    expect(none).not.toContain("?");
    const crowd = text(rehearsal((x) => { x.people![0]!.now = null; }).at("cost"));
    expect(crowd).toContain("One scheduled pass: not known, because Greenware can't tell how many records one pass takes. One record through the workflow, a run, costs 11.7 credits");
    const hook = text(rehearsal((x) => { x.starts!.built[0] = { ...x.starts!.built[0]!, type: "webhook", schedule: null }; x.report.goLive!.triggers[0]!.type = "webhook"; }).at("cost"));
    expect(hook).toContain("No scheduled pass: it is one run per POST. One record");
  });
  test("a person's monthly limit is checked with the month of the passes too", () => {
    const over = (credits: number) => rehearsal((x) => { x.monthCaps = [{ id: "A9", credits }]; }).at("cost").filter((l) => l.text.includes("A9")).map((l) => l.text);
    expect(over(1900)).toEqual(["Over a cost limit a person set: A9: about 1,932 credits a month for the 38 people it reaches now, above the 1,900 a person set"]);
    expect(over(2000)).toEqual([]);
  });
  test("the free count has its own line with what it counts, and a plan's claim about runs isn't stated of the draft", () => {
    const { b, at } = rehearsal();
    expect(at("who").slice(0, 2)).toEqual([
      { severity: "info", text: 'It reaches 38 people now, in "Champions"; the plan expected ~40' },
      { severity: "info", text: "8 companies qualify, counted for free: Qualifying customers, another source of the plan; the plan expected ~8" },
    ]);
    expect(text(b.sections.flatMap((s) => s.lines))).not.toContain("Each run counts");
    const own = b.details.find((s) => s.id === "expected")!;
    expect([own.title, text(own.lines)]).toEqual([expect.stringContaining("not compared with what was built"), expect.stringContaining("Each run counts the qualifying customers")]);
    expect(rehearsal((x) => { x.sources![0]!.now = null; }).at("who")[1]).toMatchObject({ severity: "warn", text: expect.stringContaining("how many qualify there isn't known") });
    expect(rehearsal((x) => { x.sources![0]!.now = 0; }).at("who")[1]!.severity).toBe("warn");
  });
});

describe("Gate A's three costs, by the plan", () => {
  const costs = (change: (x: GateAFacts) => void) => {
    const x = structuredClone(saved("small.A")) as GateAFacts;
    x.plan = { starts: ['audience_scheduled, weekly, segment "Champions"'], steps: [] };
    x.cost = { perRun: 11.7, perMonth: 1930, volume: 165, cap: 500, signals: [] };
    change(x);
    return text(buildGateBlock(x).sections.find((s) => s.id === "cost")!.lines);
  };
  test("known: each by its name, with what a run is", () => {
    expect(costs(() => {}).split("\n")).toEqual([
      "Testing, once: up to 500 metered credits for all of this play's tests. Tests try one row first; the last run can go over, by more if rows run together",
      "One scheduled pass: about 444 credits: the plan's 1,930 a month, every week",
      "A month, once it is on: about 1,930 credits a month and 11.7 a run, by the plan. An estimate: Greenware won't stop the play if it costs more. A run: one run per member per scheduled pass",
    ]);
  });
  test("not known yet, in words and never as a question mark", () => {
    const none = costs((x) => { x.cost = { perRun: null, volume: null, cap: 500, signals: [] }; });
    expect(none).toContain("One scheduled pass: not known yet. Verify measures what one record costs\nA month, once it is on: not known yet");
    expect(none).not.toContain("?");
    expect(costs((x) => { x.plan!.starts = ["audience_scheduled, every other Monday"]; })).toContain("One scheduled pass: not known yet, because Greenware can't read how often in the plan's words");
    expect(costs((x) => { x.plan!.starts = ["webhook from the form"]; })).toContain("No scheduled pass: something else starts each run");
  });
  test("no screen gets a cost with a question mark in it", () => {
    const e = (over: Partial<CreditEstimate>): CreditEstimate => ({ source: "draft", data: null, action: 11, total: null, atLeast: false, perMonth: null, ...over });
    expect([runCost(null), runCost(e({})), runCost(e({ data: 7, total: 18 }))]).toEqual([null, null, "~18/run (7 data + 11 action)"]);
  });
});
