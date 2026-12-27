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
import { type BlockLine, blockLines, buildGateBlock, type GateAFacts, type GateBFacts, gateWarnings, inShort } from "../src/core/gate-block.ts";
import { parseGoLive } from "../src/core/golive.ts";
import { goLiveChange } from "../src/core/golive-changes.ts";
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
    for (const start of ["2026-12-01T09:00:00", "2026-12-27", "2026-12-28T09:00:00", undefined, "", "next year", "2099", 4070908800, "2099-13-45", "2099-02-31", "2027-02-29T09:00:00", null]) expect([start, says(["audience_scheduled", weekly(start)])!.text]).toEqual([start, expect.not.stringContaining("starts nothing")]);
    expect(says(["audience_scheduled", null])).toEqual({ sure: false, text: "Publishing turns it on: Greenware can't tell from its trigger's settings when the first run would be, so it may start at once" });
    expect(says(["audience_scheduled", weekly("2026-12-01")])!.sure).toBe(true);
  });
  test("a schedule whose end date has passed isn't on from then, and one that can't be told isn't said to be over", () => {
    const until = (endDate: unknown, startDate = "2026-01-05") => ({ recurrenceType: "simple", value: { periodUnit: "weekly", startDate, endDate, timezone: "America/New_York" } });
    expect(says(["audience_scheduled", until("2026-12-01")])).toEqual({ sure: true, text: "Publishing starts nothing, by its trigger's settings: its schedule is over: its end date, 2026-12-01 (America/New_York), has passed" });
    // Its last day may not be over where its time zone is, and a day no calendar has says nothing.
    for (const end of ["2026-12-26", "2026-02-31", "soon", 5]) expect([end, says(["audience_scheduled", until(end)])]).toEqual([end, { sure: false, text: expect.stringContaining("it may start at once") }]);
    for (const end of ["2026-12-27", "2027-06-01", null]) expect([end, says(["audience_scheduled", until(end)])!.text]).toEqual([end, "Publishing turns it on: its schedule is on from then: its start date is 2026-01-05 (America/New_York)"]);
    expect(says(["audience_scheduled", until("2027-01-01", "2099-01-05")])!.sure).toBe(false);
    expect(says(["audience_scheduled", until("2026-12-01")], ["webhook"])!.text).toBe("Publishing turns it on: it runs from then on (webhook: one run per POST); its schedule is over: its end date, 2026-12-01 (America/New_York), has passed");
    expect(says(["audience_scheduled", until("2026-12-01")], ["audience_scheduled", weekly("2099-01-05")])!.text).toStartWith("Publishing starts nothing, by the settings of its 2 triggers: the first run would be on 2099-01-05");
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
    measured: { total: 11.7, top: { credits: 11.7, part: false }, volume: 160 },
    untested: { skipped: [], estimate: { total: 11, atLeast: false } },
    starts: { planned: [{ name: "c", type: "audience_scheduled", says: 'audience_scheduled, weekly, segment "Champions"', on: { ids: ["a1"], label: "Champions" } }], built: [{ id: "t1", name: "c", type: "audience_scheduled", on: { id: "a1", label: '"Champions" (a1)' }, schedule, numbers: [] }] },
  });
  x.cost!.measured = "11.7 credits (8 data + 3.7 action), the mean of 3 completed test runs";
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
      "One scheduled pass: about 468 credits, for the 40 people the plan expects (it takes 38 now). One record through the workflow, a run, costs 11.7 credits (8 data + 3.7 action), the mean of 3 completed test runs",
      "A month, once it is on: about 2,034 credits, every week for the 40 people the plan expects (it reaches 38 now). The plan counts on 160 runs a month for about 40",
    ]);
  });
  test("a cost that isn't known is said in words", () => {
    const none = text(rehearsal((x) => { x.measured = null; x.cost!.measured = "not measured (no whole test run of this draft has completed)"; }).at("cost"));
    expect(none).toContain("One scheduled pass: not known, because no whole test run of this draft has completed\nA month, once it is on: not known");
    expect(none).not.toContain("?");
    const crowd = text(rehearsal((x) => { x.people![0]!.now = null; }).at("cost"));
    expect(crowd).toContain("One scheduled pass: at least 468 credits, for the 40 people the plan expects. How many records it holds today isn't known. One record through the workflow, a run, costs 11.7 credits");
    const neither = text(rehearsal((x) => { x.people = []; x.measured!.volume = null; }).at("cost"));
    expect(neither).toContain("One scheduled pass: not known, because neither Clay nor the plan says how many records it takes. Open its audience in Clay to see how many records it holds. One pass costs that many times what one record does. One record through the workflow, a run, costs 11.7 credits");
    const hook = text(rehearsal((x) => { x.starts!.built[0] = { ...x.starts!.built[0]!, type: "webhook", schedule: null }; x.report.goLive!.triggers[0]!.type = "webhook"; }).at("cost"));
    expect(hook).toContain("No scheduled pass: it is one run per POST. One record");
  });
  test("a person's monthly limit is checked with the month of the passes too", () => {
    const over = (credits: number) => rehearsal((x) => { x.monthCaps = [{ id: "A9", credits }]; }).at("cost").filter((l) => l.text.includes("A9")).map((l) => l.text);
    expect(over(1900)).toEqual(["Over a cost limit a person set: A9: about 2,034 credits a month, every week for the 40 people the plan expects (it reaches 38 now), above the 1,900 a person set"]);
    expect(over(2100)).toEqual([]);
  });
  /** Four paid lookups and the sending step stand behind the live-run check: 14 a record in tests, 29 by Clay's estimate, for 3 companies a week. */
  const LOOKUPS = ["Find email", "Verify email", "Find phone", "Enrich person", "Add to Smartlead"];
  const guarded = (change: (x: GateBFacts) => void = () => {}) => rehearsal((x) => {
    Object.assign(x, { people: [{ name: "Closed won", kind: "accounts", now: 3, expected: "" }], sources: [], measured: { total: 14, top: { credits: 14, part: false }, volume: 13 }, untested: { skipped: LOOKUPS, estimate: { total: 29, atLeast: false } } });
    x.cost!.measured = "14 credits (8 data + 6 action), the mean of 3 completed test runs";
    change(x);
  });
  const costs = (x: ReturnType<typeof guarded>) => ["One scheduled pass", "A month"].map((name) => x.at("cost").find((l) => l.text.startsWith(name))!);
  const raises = { raw: 'node "Find email" limit: 25 → 50', says: 'changes the limit of "Find email" from 25 to 50', runMode: false, call: false, volume: { ratio: 2, tested: "25", live: "50" } };
  test("steps that no test ran are in both costs: from what was measured to Clay's estimate, with their names, and beside the prompt too", () => {
    const x = guarded();
    const [pass, month] = costs(x);
    const skipped = 'The tests skipped "Find email", "Verify email", "Find phone", "Enrich person", "Add to Smartlead", which publishing turns on';
    expect(pass!.text).toBe(`One scheduled pass: about 42 to 87 credits, for the 3 companies it takes now. One record through the workflow, a run, costs 14 credits (8 data + 6 action), the mean of 3 completed test runs, and once live about 14 to 29. ${skipped}. The upper figure is Clay's estimate of the whole draft, 29 a record`);
    expect(month!.text).toStartWith("A month, once it is on: about 183 to 378 credits, every week for the 3 companies it reaches now");
    expect(month!.text).toContain(skipped);
    expect(inShort(x.b).costs.slice(0, 2)).toEqual(["About 42 to 87 credits a scheduled pass, for the 3 companies it takes now", expect.stringMatching(/^About 183 to 378 credits a month once on, every week/)]);
    // The same with no step skipped: the tests may not have met the dearest way through.
    expect(costs(guarded((y) => { y.untested!.skipped = []; }))[0]!.text).toStartWith("One scheduled pass: about 42 to 87 credits, for the 3 companies");
  });
  test("without an estimate to go by, the real cost is higher and unknown, and that is marked", () => {
    for (const [estimate, why] of [[null, "Clay gave no estimate of the whole draft"], [{ total: 29, atLeast: true }, "is only the least it can cost"], [{ total: 9, atLeast: false }, "is lower than what the tests cost without the steps they skipped"]] as const) {
      const x = guarded((y) => { y.untested!.estimate = estimate; });
      const [pass, month] = costs(x);
      expect([pass!.severity, month!.severity, pass!.text, month!.text]).toEqual(["warn", "info", expect.stringContaining(why), expect.stringMatching(/at least (?:183|378) credits, every week for the 3 companies it reaches now\. /)]);
      for (const l of inShort(x.b).costs.slice(0, 2)) expect(l).toMatch(/^At least \d+ credits .*\. Clay/);
    }
    expect(costs(guarded((y) => { y.untested!.skipped = null; }))[0]!.text).toContain("Publishing may turn on steps that the tests skipped, and Greenware can't tell which");
  });
  /** An edit of golive.md as it is read there. */
  const edit = (line: string) => parseGoLive(`${line}\n`).edits.map(goLiveChange);
  test("whatever go-live changes of a step but its run mode, no test ran it, so the cost is only known to be more", () => {
    for (const [line, says] of [
      ['- node "Find email" tools.0.inputMappingConfig.limit.value: 25 → 50', 'the limit of "Find email" from 25 to 50'],
      ['- node "Find email" tools.0.actionKey: "find-people" → "find-people-and-phones"', 'from "find-people" to "find-people-and-phones"'],
      ['- node "Find email" tools.0.inputMappingConfig.include_phone.value: false → true', "from false to true"],
      ['- node "Find email" model: "small" → "large"', 'the model of "Find email" from "small" to "large"'],
      ['- node "Find email" tools.0.inputMappingConfig.job_titles.value: ["CEO"] → ["CEO","CFO","VP Sales"]', 'the job titles of "Find email"'],
      // The run mode, and something else in the same edit.
      ['- node "Play settings" mergeInputMappingConfig: {"run_mode":"test","limit":5} → {"run_mode":"live","limit":50}', '"Play settings"'],
    ] as const) {
      const x = guarded((y) => { y.untested!.skipped = []; y.goLive.changes = edit(line); y.monthCaps = [{ id: "A9", credits: 5000 }]; });
      const [pass, month] = costs(x);
      expect([line, pass!.severity, pass!.text]).toEqual([line, "warn", expect.stringMatching(/^One scheduled pass: at least 87 credits, for the 3 companies it takes now\. /)]);
      expect(pass!.text).toContain("No test ran what go-live changes: ");
      expect(pass!.text).toContain(says);
      expect(month!.text).toStartWith("A month, once it is on: at least 378 credits, every week for the 3 companies it reaches now. No test ran what go-live changes");
      expect(inShort(x.b).costs.slice(0, 2)).toEqual([expect.stringMatching(/^At least 87 credits a scheduled pass.*\. No test ran/), expect.stringMatching(/^At least 378 credits a month.*\. No test ran/)]);
      // Far below the limit, and still not known to be kept.
      expect(x.at("cost").filter((l) => l.text.includes("A9")).map((l) => l.text)).toEqual([expect.stringMatching(/^Can't tell whether it keeps a cost limit a person set: A9: at least 378 credits a month.* The limit is 5,000$/)]);
    }
    for (const line of ['- node "Play settings" mergeInputMappingConfig.run_mode.candidates.0.value: "test" → "live"', '- trigger audience_scheduled batchProcessing: null → {"batchSize":50}']) expect([line, costs(guarded((y) => { y.goLive.changes = edit(line); }))[0]!.text]).toEqual([line, expect.stringContaining("about 42 to 87 credits")]);
  });
  test("the costliest test and Clay's estimate: the higher of them is the most, with nothing skipped too", () => {
    const at = (highest: number, total: number, mean = 9) => guarded((y) => { y.untested = { skipped: [], estimate: { total, atLeast: false } }; Object.assign(y.measured!, { total: mean, top: { credits: highest, part: false } }); y.runCaps = [{ id: "A8", credits: 30 }]; });
    expect(costs(at(9, 17))[0]!.text).toStartWith("One scheduled pass: about 27 to 51 credits, for the 3 companies");
    const dear = at(35, 29, 14);
    expect(costs(dear)[0]!.text).toContain("and once live about 14 to 35. The upper figure is the costliest test run, 35 a record");
    expect(dear.at("cost").filter((l) => l.text.includes("A8"))).toEqual([{ severity: "warn", text: "May go over a cost limit a person set: A8: about 14 to 35 credits a run. Only the lower figure is within the 30 a person set" }]);
  });
  test("a plan that counts on weekly and a draft that goes live daily: the prompt and the body give the same month, for what the audience holds", () => {
    const daily = guarded((y) => { Object.assign(y.measured!, { volume: 4 }); y.untested!.estimate!.total = 17; (y.starts!.built[0]!.schedule as { value: { periodUnit: string } }).value.periodUnit = "daily"; });
    expect(costs(daily)[1]!.text).toStartWith("A month, once it is on: about 1,278 to 1,551 credits, every day for the 3 companies it reaches now. ");
    expect(costs(daily)[1]!.text).toContain("The draft starts every day and the plan counted on every week: 7 times as often as you approved");
    expect(inShort(daily.b).costs[1]).toBe("About 1,278 to 1,551 credits a month once on, every day for the 3 companies it reaches now");
    // Where the plan counts on more than there are today, its number stands.
    const more = guarded((y) => { Object.assign(y.measured!, { volume: 40 }); });
    expect(costs(more).map((l) => l.text)).toEqual([expect.stringMatching(/^One scheduled pass: about 129 to 267 credits, for the plan's 10 companies a start \(it takes 3 now\)\. /), expect.stringMatching(/^A month, once it is on: about 560 to 1,160 credits at the plan's 40 runs a month \(it reaches 3 now\)\. /)]);
  });
  /** The plan's audience, or another one that the draft names instead. */
  const audience = (y: GateBFacts, now: number | null, expected: string) => { y.people = [{ name: "Closed won", kind: "accounts", now, expected }]; };
  test("40 people expected, 33 runs a month and 3 there today: the highest of them counts, and a limit goes by it", () => {
    const x = guarded((y) => { audience(y, 3, "~40"); Object.assign(y.measured!, { volume: 33 }); y.untested = { skipped: [], estimate: { total: 14, atLeast: false } }; y.monthCaps = [{ id: "A9", credits: 1000 }]; });
    expect(costs(x).map((l) => l.text)).toEqual([expect.stringMatching(/^One scheduled pass: about 560 credits, for the 40 companies the plan expects \(it takes 3 now\)\. /), expect.stringMatching(/^A month, once it is on: about 2,433 credits, every week for the 40 companies the plan expects \(it reaches 3 now\)\. /)]);
    expect(x.at("cost").filter((l) => l.text.includes("A9")).map((l) => l.text)).toEqual(["Over a cost limit a person set: A9: about 2,433 credits a month, every week for the 40 companies the plan expects (it reaches 3 now), above the 1,000 a person set"]);
  });
  test("a draft on another audience than the plan's: the plan's numbers say nothing of it, by id and by name", () => {
    const other = (now: number | null, label: string) => guarded((y) => { audience(y, now, ""); y.starts!.built[0]!.on = { id: "a9", label }; y.monthCaps = [{ id: "A9", credits: 100_000 }]; });
    expect(costs(other(5000, '"Everybody" (a9)'))[0]!.text).toStartWith("One scheduled pass: about 70,000 to 145,000 credits, for the 5,000 companies it takes now. ");
    const unread = other(null, '"Everybody" (a9)');
    expect(costs(unread).map((l) => l.text)).toEqual([expect.stringContaining("One scheduled pass: not known, because Clay gave no count of its audience, and that isn't known to be the plan's"), expect.stringContaining("can't be told, because Clay gave no count of its audience, and that isn't known to be the plan's")]);
    expect(unread.at("cost").filter((l) => l.text.includes("A9"))).toEqual([{ severity: "warn", text: expect.stringMatching(/^Can't tell whether it keeps a cost limit a person set: A9: what a month costs isn't known/) }]);
    // Saved anew under another id, it is still the plan's.
    expect(costs(other(null, '"champions" (a9)'))[0]!.text).toStartWith("One scheduled pass: at least 87 credits, for the plan's 3 companies a start. How many records it holds today isn't known. ");
  });
  test("nobody there today and no number from the plan: what it costs isn't known, and neither is whether a limit is kept", () => {
    const x = guarded((y) => { audience(y, 0, ""); Object.assign(y.measured!, { volume: null }); y.monthCaps = [{ id: "A9", credits: 300 }]; });
    const why = "because nobody is in its audience today, and the plan gives no number for it";
    expect(costs(x).map((l) => l.text)).toEqual([expect.stringContaining(`not known, ${why}`), expect.stringContaining(`not known, ${why}`)]);
    expect(x.at("cost").filter((l) => l.text.includes("A9")).map((l) => l.text)).toEqual([`Can't tell whether it keeps a cost limit a person set: A9: what a month costs isn't known, ${why}. The limit is 300`]);
    expect(costs(guarded((y) => { audience(y, 0, "~40"); }))[0]!.text).toContain("for the 40 companies the plan expects (it takes 0 now)");
  });
  test("a second trigger by webhook: beside the prompt too, the figure is only the least", () => {
    const x = guarded((y) => { y.starts!.built.push({ id: "t2", name: null, type: "webhook", on: null, schedule: null, numbers: [] }); y.monthCaps = [{ id: "A9", credits: 5000 }]; });
    const says = "It also starts by webhook, and how often isn't known";
    expect(inShort(x.b).costs.slice(0, 2)).toEqual([`At least 87 credits a scheduled pass, for the 3 companies it takes now. ${says}`, `At least 378 credits a month once on, every week for the 3 companies it reaches now. ${says}`]);
    expect(costs(x).map((l) => l.text)).toEqual([expect.stringMatching(/^One scheduled pass: at least 87 credits.*It also starts by webhook/), expect.stringMatching(/^A month, once it is on: at least 378 credits.*It also starts by webhook/)]);
    expect(x.at("cost").filter((l) => l.text.includes("A9"))).toEqual([{ severity: "warn", text: expect.stringMatching(/^Can't tell whether it keeps a cost limit a person set: A9: at least 378 credits.*It also starts by webhook/) }]);
  });
  test("a run that failed or waits counts for the most, and a waterfall's price is only the least", () => {
    const cut = guarded((y) => { y.measured!.top = { credits: 35, part: true }; y.untested!.skipped = []; y.runCaps = [{ id: "A8", credits: 30 }]; });
    expect(costs(cut)[0]!.text).toStartWith("One scheduled pass: at least 105 credits, for the 3 companies it takes now. ");
    expect(costs(cut)[0]!.text).toContain("and once live at least 35. The costliest test run didn't finish, so it shows only a part of its cost");
    expect(cut.at("cost").filter((l) => l.text.includes("A8")).map((l) => l.text)).toEqual(["May go over a cost limit a person set: A8: at least 35 credits a run. The limit is 30"]);
    // Clay's estimate of the whole draft is above what that run had cost.
    // One that stopped under Clay's estimate may go past it: 28 of 29 when it paused.
    const under = guarded((y) => { y.measured!.top = { credits: 28, part: true }; y.untested!.skipped = []; });
    expect([costs(under)[0]!.text, inShort(under.b).costs[0]]).toEqual([expect.stringMatching(/^One scheduled pass: at least 87 credits, .*The costliest test run didn't finish/), expect.stringMatching(/^At least 87 credits/)]);
    // One that cost no more than the others says nothing new.
    expect(costs(guarded((y) => { y.measured!.top = { credits: 14, part: true }; }))[0]!.text).toStartWith("One scheduled pass: about 42 to 87 credits");
    const waterfall = guarded((y) => { y.untested!.estimate = { total: 29, atLeast: true, waterfall: true }; });
    expect(costs(waterfall)[0]!.text).toStartWith("One scheduled pass: at least 87 credits");
    expect(costs(waterfall)[0]!.text).toContain("Clay's estimate of the whole draft, 29 a record, takes the average of a waterfall's providers, so a record can cost more");
  });
  test("over made-up plays: no figure is below the most it can cost by a separate calculation, unless it says so, and the prompt says it too", () => {
    let seed = 7;
    const any = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const pick = <T,>(xs: readonly T[]): T => xs[any(xs.length)]!;
    const HOURS: Record<string, number> = { hourly: 1, daily: 24, weekly: 168, monthly: 730 };
    const figures = (s: string) => [...s.matchAll(/(at least|to|about) ([\d,]+(?:\.\d+)?)(?= (?:credits|to))/gi)].map((m) => Number(m[2]!.replaceAll(",", "")));
    const seen = { sure: 0, atLeast: 0, unknown: 0, may: 0, kept: 0 };
    for (let i = 0; i < 3000; i++) {
      const rows = Array.from({ length: 1 + any(5) }, () => 1 + any(400) / 10);
      const failed = pick([null, null, null, 1 + any(900) / 10]);
      const total = Math.round((rows.reduce((a, b) => a + b, 0) / rows.length) * 10) / 10;
      const [now, expected, volume, unit, says] = [pick([null, 0, 1, 3, 38, 106, 5000]), pick([null, null, 0, 2, 40, 300]), pick([null, 1, 4, 13, 160, 900]), pick(Object.keys(HOURS)), pick(["daily", "weekly", "weekly", "every other Monday"])];
      const estimate = pick([null, ...Array.from({ length: 5 }, () => ({ total: 1 + any(50), atLeast: false })), { total: 5, atLeast: true }, { total: 60, atLeast: true, waterfall: true as const }, { total: null, atLeast: false }]);
      const changes = pick([[], [], [], [raises], edit('- node "Find email" model: "small" → "large"')]);
      const [batch, another, second, skipped] = [pick([undefined, undefined, 1, 50]), pick([false, false, true]), pick([false, false, false, true]), pick([[], LOOKUPS, null])];
      const limit = 1 + any(40_000);
      const top = Math.max(...rows, failed ?? 0);
      const x = guarded((y) => {
        y.measured = { total, top: { credits: top, part: top > Math.max(...rows) }, volume };
        // What the plan expects is only on record for its own audience.
        audience(y, now, expected === null || another ? "" : `~${expected}`);
        y.untested = { skipped, estimate };
        y.goLive.changes = changes;
        y.monthCaps = [{ id: "A9", credits: limit }];
        y.starts!.planned[0]!.says = `audience_scheduled, ${says}, segment "Champions"`;
        Object.assign(y.starts!.built[0]!, { schedule: { recurrenceType: "simple", value: { periodUnit: unit } }, ...(batch ? { batch } : {}), ...(another ? { on: { id: "a9", label: '"Everybody" (a9)' } } : {}) });
        if (second) y.starts!.built.push({ id: "t2", name: null, type: "webhook", on: null, schedule: null, numbers: [] });
      });
      // The most it can come to, reckoned apart from live-cost.ts; the plan's runs a month are only known to half a run.
      const pace = { daily: 24, weekly: 168 }[says];
      const known = Math.max(now ?? 0, another ? 0 : expected ?? 0, another || volume === null || !pace ? 0 : (volume - 0.5) * (pace / 730));
      const records = Math.min(known, batch ?? Infinity);
      const dearest = Math.max(top, estimate?.total ?? 0);
      const held = batch !== undefined && known >= batch;
      const sure = !!estimate?.total && !estimate.atLeast && !changes.length && top <= Math.max(...rows) && !(skipped?.length !== 0 && estimate.total < top)
        && !second && (held || (now !== null && (another || volume === null || !!pace)));
      const [body, short] = [costs(x).map((l) => l.text), inShort(x.b).costs];
      const said = x.at("cost").filter((l) => l.text.includes("A9"));
      body.forEach((text, k) => {
        const least = Math.round(records * dearest * (k ? 730 / HOURS[unit]! : 1) - 1e-6);
        if (!known) return expect([i, text]).toEqual([i, expect.stringMatching(/not known, because|can't be told, because/)]);
        const lead = text.split(/\. /)[0]!;
        expect([i, text, figures(lead).at(-1)! >= least]).toEqual([i, text, true]);
        expect([i, /at least/.test(lead), /^At least/.test(short[k]!), figures(short[k]!.split(/\. /)[0]!)]).toEqual([i, !sure, !sure, figures(lead)]);
      });
      // A limit that no line speaks of is one that is known to be kept.
      const most = records * dearest * (730 / HOURS[unit]!);
      if (!said.length) expect([i, !!known, sure, most <= limit + 1]).toEqual([i, true, true, true]);
      seen.kept += said.length ? 0 : 1;
      seen.may += /^May/.test(said[0]?.text ?? "") ? 1 : 0;
      seen[!known ? "unknown" : sure ? "sure" : "atLeast"]++;
    }
    expect(Object.entries(seen).filter(([, n]) => n < 100)).toEqual([]);
  }, 30_000);
  test("a person's limit is compared with the most it can cost: between the two figures it isn't called kept", () => {
    const at = (credits: number, change: (x: GateBFacts) => void = () => {}) => guarded((x) => { x.monthCaps = [{ id: "A9", credits }]; change(x); });
    const lines = (x: ReturnType<typeof guarded>, id = "A9") => x.at("cost").filter((l) => l.text.includes(id));
    expect(lines(at(300))).toEqual([{ severity: "warn", text: "May go over a cost limit a person set: A9: about 183 to 378 credits a month, every week for the 3 companies it reaches now. Only the lower figure is within the 300 a person set" }]);
    expect(inShort(at(300).b).costs.at(-1)).toStartWith("May go over a cost limit a person set: A9");
    expect(lines(at(150))[0]!.text).toStartWith("Over a cost limit a person set: A9: about 183 to 378 credits a month");
    expect(lines(at(400))).toEqual([]);
    expect(lines(at(300, (x) => { x.untested!.estimate = null; }))[0]!.text).toBe("Can't tell whether it keeps a cost limit a person set: A9: at least 183 credits a month, every week for the 3 companies it reaches now. The limit is 300");
    expect(lines(at(300, (x) => { x.untested!.skipped = []; x.goLive.changes = [raises]; }))[0]!.text).toStartWith("May go over");
    const run = guarded((x) => { x.runCaps = [{ id: "A8", credits: 20 }]; });
    expect(lines(run, "A8")[0]!.text).toBe("May go over a cost limit a person set: A8: about 14 to 29 credits a run. Only the lower figure is within the 20 a person set");
  });
  test("a batch size takes that many of them in a pass, and an hourly start puts its figure first", () => {
    const x = guarded((y) => { y.untested!.skipped = []; y.starts!.built[0]!.batch = 1; });
    expect(costs(x).map((l) => l.text.slice(0, 110))).toEqual([expect.stringMatching(/^One scheduled pass: about 14 to 29 credits, for 1 of the 3 companies it reaches now, by its batch size/), expect.stringMatching(/^A month, once it is on: about 61 to 126 credits, every week for 1 of the 3/)]);
    expect(costs(guarded((y) => { y.starts!.built[0]!.batch = 50; }))[0]!.text).toContain("for the 3 companies it takes now");
    const hourly = guarded((y) => { (y.starts!.built[0]!.schedule as { value: { periodUnit: string } }).value.periodUnit = "hourly"; });
    expect(inShort(hourly.b).costs[1]!.slice(0, 40)).toBe("About 30,660 to 63,510 credits a month o");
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
    const e = (over: Partial<CreditEstimate>): CreditEstimate => ({ source: "draft", data: null, action: 11, total: null, atLeast: false, ...over });
    expect([runCost(null), runCost(e({})), runCost(e({ data: 7, total: 18 }))]).toEqual([null, null, "~18/run (7 data + 11 action)"]);
  });
});
