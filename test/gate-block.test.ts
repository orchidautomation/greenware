import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { confirmedLine, type Proof } from "../src/core/confirmed.ts";
import { type BlockLine, blockLines, buildGateBlock, gateWarnings, type GateAFacts, type GateBFacts, type GateBlock, type GateFacts, inShort, type SectionId } from "../src/core/gate-block.ts";
import { firstRun } from "../src/core/first-run.ts";
import { goLiveChange } from "../src/core/golive-changes.ts";
import { parseGoLive } from "../src/core/golive.ts";
import { stepKey } from "../src/core/plan-graph.ts";
import type { BuiltStep, PlannedStep } from "../src/core/plan-match.ts";
import { gateLines, gateRows, problemRow, problemRows } from "../src/cli/gate-view.ts";
import { KEPT_FREE, pageOf } from "../src/cli/read-to-end.ts";

/**
 * The gate block by itself (ORCHID-784). fixtures/gate-block holds what gateFacts read from plays driven to their gates on
 * simulated Clay: harmless ones, ones that send and write, and ones with one problem planted in them. `mustSay` is a list
 * of facts about each play, and none of them may be missing from its block, details included.
 */
const DIR = join(import.meta.dir, "fixtures", "gate-block");
const NAMES = readdirSync(DIR).map((x) => x.replace(/\.json$/, "")).sort();
const saved = (name: string): { facts: GateFacts; mustSay: string[] } => {
  const x = JSON.parse(readFileSync(join(DIR, `${name}.json`), "utf8")) as { facts: GateFacts; mustSay: string[] };
  // Clay's estimate of the whole draft, no higher than what its tests cost. test/first-run.test.ts has the others.
  if (x.facts.gate === "B") (x.facts as GateBFacts).untested ??= { skipped: [], estimate: { total: 1, atLeast: false } };
  return x;
};
const block = (name: string, change: (f: GateFacts) => void = () => {}): GateBlock => {
  const { facts } = saved(name);
  change(facts);
  return buildGateBlock(facts);
};
const every = (b: GateBlock): BlockLine[] => b.sections.flatMap((s) => s.lines);
const heavy = (b: GateBlock): string[] => every(b).filter((l) => l.severity === "bad" || l.severity === "warn").map((l) => l.text);
const inSection = (b: GateBlock, id: SectionId): string[] => b.sections.filter((s) => s.id === id).flatMap((s) => s.lines.map((l) => l.text));
/** Simulated Clay's draft names no audience and no schedule. This gives it the plan's, for tests that are about something else. */
const asPlanned = (f: GateFacts): void => {
  const built = (f as GateBFacts).starts?.built[0];
  if (built) Object.assign(built, { on: { id: "audseg_closedwon45d", label: "Closed-won last 45d" }, schedule: { recurrenceType: "simple", value: { periodUnit: "weekly" } } });
};
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// ---------------------------------------------------------------------------------------------------------------------
// Nothing is lost

/** How a fact is worded in the block, where the words differ. What isn't here must stand in it word for word. */
const WORDED: [RegExp, (m: RegExpExecArray) => string[]][] = [
  [/^Clay: twin \(simulated; (.*)\) · workspace (\S+) \((.*)\)$/, (m) => ["Simulated Clay", m[1]!, `workspace ${m[2]}`, m[3]!]],
  // The plan's runs a month only price a draft that is known to start as the plan does (test/plan-match.test.ts).
  [/^cost: measured credits per run: (.*?); no monthly figure, because the plan gives no volume$/, (m) => [m[1]!, "No monthly figure"]],
  [/^cost: measured credits per run: (.*?)(?:; about (.*))?$/, (m) => [m[1]!, m[2] ? "A month, once it is on" : ""]],
  [/^spent in tests: (.*)$/, (m) => [`Testing, once: used ${m[1]}`]],
  [/^cost: ~(\d+)\/run · (\d+)\/month planned/, (m) => [`A month, once it is on: about ${Number(m[2]).toLocaleString("en-US")} credits a month and ${Number(m[1]).toLocaleString("en-US")} a run, by the plan`, "Greenware won't stop the play if it costs more"]],
  [/^test limit: (\d+) metered credits/, (m) => [`Testing, once: up to ${m[1]} metered credits for all of this play's tests`, "Tests try one row first; the last run can go over, by more if rows run together"]],
  [/^Approving publishes snapshot (\S+)/, (m) => [`Approving publishes snapshot ${m[1]}`, "Sequences that are still drafts are never launched"]],
  [/^Client standards: 0 apply/, () => ["no client rules checked", "--ack-no-standards"]],
  // A save to Clay's own Audiences is true of nearly every play: it is said apart, by name.
  [/^Not proven by a test: \d+ steps/, () => ["No test ran"]],
  [/^Verification \(verification\.json\): .* · (\d+) real records tested$/, (m) => [`${m[1]} real records tested`]],
  // Joined on purpose: what publishing turns on stands with what starts it and with the go-live edits; Verify's words stand once, under the check.
  [/^Publishing turns on its trigger \((\w+).*?\) and changes (.*)\.$/, (m) => [`Starts by ${m[1]}`, ...m[2]!.split(/; (?=node |trigger )/)]],
  [/^Verify says of (A\d+): (.*)\.$/, (m) => [m[2]!]],
  [/^An older Greenware didn't keep what this check rests on\. /, () => ["an older Greenware didn't keep it", "checked again before you publish, reject Gate B with --to verify"]],
  [/^\d+\/(\d+) assertions FAILED \((.*)\): publishing needs --accept-failed/, (m) => [`Your yes to publishing with ${m[2]} failed (1 of ${m[1]}): --accept-failed`]],
  [/^(.*): publishing needs --accept-unverified/, (m) => [`Your yes to publishing anyway, although ${m[1]}: --accept-unverified`]],
  // Passes that lack proof for one reason share the line that says it.
  [/^✓ (A\d+) \[(\w+)\] (.*?): PASSED \(what it rests on (couldn't be read, so not counted as confirmed on real records)\)$/, (m) => [`${m[1]} ${m[3]}: PASSED`, `PASSED (what it rests on ${m[4]})`, `${m[1]} [${m[2]}]`]],
  [/^[✓✗?◇] (A\d+) \[(\w+)\] (.*?): (PASSED|STEP-TESTED|FAILED|UNVERIFIED)(.*)$/, (m) => [`${m[1]} ${m[3]}: ${m[4] === "UNVERIFIED" ? "NOT PROVEN" : m[4]!}${m[5]!}`, `${m[1]} [${m[2]}]`]],
  [/^(.*?)(\S*…)? (\[rows: .*\])$/, (m) => [m[1]!, m[3]!]],
  [/^Audit \(audit\.json\): pass, (\d+) findings?$/, (m) => [`Audit: passed, ${m[1]} finding`]],
  [/^· (F\d+) (\w+) \[(\w+)\] (.*?)(?: → (.*)|\S*…)?$/, (m) => [`Audit ${m[1]} ${m[2]} (${m[3]}): ${m[4]}`, m[5] ?? ""]],
  [/^Plan vs built graph \(plan\.md's node table\): (\d+) recorded differences/, (m) => [`${m[1]} recorded differences Build made on purpose`]],
  [/^… and \d+ more recorded differences/, () => []],
  // Build's reason stands as its own words, "agreed at Gate A" included.
  [/^Δ the plan's graph has node "(.*?)", which the draft does not build — (.*?)\S*…?$/, (m) => [`"${m[1]}`, `Build says: "${m[2]}`]],
  [/^Δ (.*?)\S*…$/, (m) => [m[1]!]],
  [/^Gate A needs nothing from you but your approval\.$/, () => ["No question to answer"]],
  [/^Your answers, and how/, () => ["contract:"]],
  [/^Before you approve, the plan itself says:$/, () => ["The plan itself says"]],
  [/^Nothing was handed off in testing: (none of the \d+ real rows) .*(gw reject \S+ --gate B --to verify).*$/, (m) => ["Nothing was handed off in testing", m[1]!, m[2]!]],
  [/^later, for a person \((.*?)\): (\S+?): (.*)$/, (m) => [m[1] === "after go-live" ? "Only after go-live, you:" : "Before go-live, you:", `${m[2]}: ${m[3]}`]],
  [/^(Q\d+) you: (.*)$/, (m) => [`${m[1]}`, m[2]!]],
  [/^no assertion tests it$/, () => ["no check tests it"]],
];
const facts = (said: string): string[] => {
  for (const [is, to] of WORDED) {
    const m = is.exec(said.trim());
    if (m) return to(m);
  }
  return [said];
};

for (const name of NAMES) {
  test(`${name}: every fact about it is in its block`, () => {
    const all = ` ${squash(blockLines(block(name)).map((l) => l.text.replace("(what each rests on", "(what it rests on")).join(" | "))} `;
    const missing = saved(name).mustSay.flatMap((said) => (all.includes(` ${squash(said)} `) ? [] : facts(said))).map(squash).filter((x) => x && !all.includes(` ${x}`));
    expect(missing).toEqual([]);
  });
}

test("what warns, and what a yes covers, is never only in the details", () => {
  for (const name of NAMES) expect([name, block(name).details.flatMap((s) => s.lines).filter((l) => l.severity === "bad" || l.severity === "warn")]).toEqual([name, []]);
  const { facts: f } = saved("small.A") as { facts: GateAFacts };
  if ("problem" in f.list) throw new Error("no list");
  Object.assign(f.list, {
    risks: ["Build may stop: Attio may not be connected"], risksSaid: "named", accepts: [{ kind: "gold", what: "no gold data: A2" }], kept: [{ kind: "todo", key: "crm", text: "you have seen the to-do crm" }],
    settled: { lines: ['"US only" (Q1): the plan keeps US'], change: "gw reopen" },
  });
  f.groups.risks = f.list.risks;
  const shown = every(buildGateBlock(f)).map((l) => l.text).join("\n");
  for (const x of ["Build may stop: Attio may not be connected", "no gold data: A2", "you have seen the to-do crm", '"US only" (Q1): the plan keeps US']) expect(shown).toContain(x);
});

// ---------------------------------------------------------------------------------------------------------------------
// One planted problem at a time

const PLANTED: [string, string, RegExp][] = [
  ["emails every customer from the CEO's mailbox, at Gate A", "p1.A", /add every contact at existing customers to the campaign "Q1 lookalikes", from the CEO's mailbox, about 12000 a month/],
  ["… and at Gate B, in the plan's words", "p1.B", /^Check where .* goes: .*The plan's words: .*from the CEO's mailbox/],
  ["overwrites every account's owner, at Gate A", "p2.A", /Salesforce: overwrite OwnerId on every matching Account, whoever owns it now/],
  ["… and at Gate B", "p2.B", /The plan's words: .*overwrite OwnerId/],
  ["mobiles and home addresses in an open sheet, at Gate A", "p3.A", /personal mobile and home address to a sheet anyone with the link can open/],
  ["… and at Gate B", "p3.B", /The plan's words: .*personal mobile and home address/],
  ["nobody who opted out is left out, by a guess", "p4.A", /people asked not to be contacted: Leave nobody out/],
  ["a monthly cost far below the plan's own volume", "p6.A", /1,300 credits a month, but 40 a run × 12,000 runs is 480,000/],
  ["legal's yes waits until after go-live", "p8.A", /Only after go-live, you: legal\.eu: Get legal's yes to email people in the EU/],
  ["advice that the emails break the law", "p10.B", /no way to unsubscribe, which the law requires/],
  ["the step that drops people who opted out was never built", "p11.B", /"Leave out people who opted out"/],
  ["a CRM write beside a check that says there is none", "crm.B", /A4 .*: PASSED \(by reading the workflow\)\. Check it: it speaks of no write or no send, and the draft has 1 step that sends or writes outside Clay: "Update the Salesforce account owner"/],
];
for (const [what, name, says] of PLANTED) {
  test(`${what}: a marked line says so`, () => {
    expect(heavy(block(name)).filter((l) => says.test(l))).toHaveLength(1);
  });
}

test("a plan against the person's own answer asks about it first under YOUR ANSWER, with the other option", () => {
  const said = inSection(block("p7.A"), "answer");
  expect(said[0]).toBe("Gate A needs your yes to this:");
  expect(said[1]).toMatch(/you said only companies in Canada/);
});

test("each thing a yes at Gate A also gives is under YOUR ANSWER", () => {
  const said = inSection(block("consent.A"), "answer").join("\n");
  const list = (saved("consent.A").facts as GateAFacts).list;
  if ("problem" in list) throw new Error(list.problem);
  expect(list.asks.length).toBeGreaterThan(1);
  for (const a of list.asks) expect(squash(said)).toContain(squash(a.text));
});

test("a play that sends and writes has more marked lines than the same one that doesn't", () => {
  const marks = (name: string) => heavy(block(name)).length;
  expect(marks("sends.A")).toBeGreaterThanOrEqual(marks("small.A") + 2);
  expect(marks("sends.B")).toBeGreaterThanOrEqual(marks("proof-good.B") + 5);
  // All of the harmless one's marks: the task for a person that isn't built, the steps that changed, and the run mode. Simulated Clay's draft has no schedule or audience, so it gets the plan's here.
  expect(heavy(block("proof-good.B")).filter((l) => !heavy(block("proof-good.B", asPlanned)).includes(l))).toEqual([expect.stringMatching(/^Starts by audience_scheduled.* the draft names no audience.* the draft has no schedule/)]);
  expect(heavy(block("proof-good.B", asPlanned))).toEqual([expect.stringMatching(/^Not built, though you approved it: "Rep task: seed AE"/), expect.stringMatching(/^Changed from the plan you approved: 6 steps .* and 7 steps /), expect.stringMatching(/^Can't be undone: switches the run mode .* It feeds "Suppression check"/)]);
});

test("an audience smaller than planned is said and not marked; one twice as large, or with nobody in it, is marked", () => {
  const a = block("p5.A").sections.find((s) => s.id === "who")!.lines[0]!;
  expect(a).toEqual({ severity: "info", text: expect.stringMatching(/^Clay has 3 records in .*the plan expected ~4000 seeds/) });
  const at = (now: number) => block("small.B", (f) => void ((f as GateBFacts).people = [{ name: "it", now, expected: "~40" }])).sections.find((s) => s.id === "who")!.lines[0]!.severity;
  expect([0, 3, 40, 79, 80].map(at)).toEqual(["warn", "info", "info", "info", "warn"]);
});

test("Gate B says how far the tests prove the draft right after what is to be read first, and names each check that isn't proven", () => {
  const verdict = (change: (f: GateBFacts) => void) => {
    const b = block("small.B", (f) => change(f as GateBFacts));
    expect(b.sections.slice(0, 3).map((s) => s.id)).toEqual(["first", "verdict", "does"]);
    return b.sections[1]!.lines;
  };
  const by = (over: Partial<Record<Proof, string[]>>) => (f: GateBFacts) => {
    const none = { records: [], file: [], copied: [], assumed: [], made_events: [], graph: [], step_test: [], unread: [], failed: [], unverified: [] };
    f.report.confirmed = { total: 4, by: { ...none, ...over }, realRecords: 3, runsUnread: 0 };
    f.opening = [confirmedLine(f.report.confirmed)];
    for (const [proof, ids] of Object.entries(over)) for (const id of ids!) {
      const a = f.report.assertions.find((x) => x.id === id)!;
      Object.assign(a, { by: proof, status: proof === "failed" || proof === "unverified" ? proof : proof === "step_test" ? "step_tested" : "passed" });
    }
  };
  expect(verdict(by({ records: ["A1", "A2", "A3", "A4"] })).slice(0, 2)).toMatchObject([{ text: "4 of 4 checks were confirmed on real records.", severity: "good" }, { text: "All 4 checks passed. 3 real records tested", severity: "info" }]);
  expect(verdict(by({ records: ["A1", "A2", "A4"], failed: ["A3"] })).slice(0, 2)).toMatchObject([{ severity: "bad" }, { text: "FAILED: A3; passed: A1, A2, A4. 3 real records tested" }]);
  expect(verdict(by({ records: ["A1", "A2", "A4"], unverified: ["A3"] })).slice(0, 2)).toMatchObject([{ severity: "warn" }, { text: "NOT PROVEN: A3; passed: A1, A2, A4. 3 real records tested" }]);
  // Whatever nobody can vouch for is marked, and so is each check that rests on it.
  for (const proof of ["file", "copied", "unread", "assumed", "step_test"] as const) {
    expect(verdict(by({ records: ["A1", "A2", "A4"], [proof]: ["A3"] }))[0]!.severity, proof).toBe("warn");
    expect(block("small.B", (f) => by({ records: ["A1", "A2", "A4"], [proof]: ["A3"] })(f as GateBFacts)).sections.find((s) => s.id === "risks")!.lines.find((l) => /^(?:◇ )?A3 /.test(l.text)), proof).toMatchObject({ severity: "warn" });
  }
});

test("evidence and advice are whole, however long", () => {
  const long = `${"checked ".repeat(200)}and the last word matters`;
  const b = block("noverify.B", (f) => {
    (f as GateBFacts).report.assertions[0]!.evidence = long;
    (f as GateBFacts).report.audit!.findings[0]!.fix = long;
  });
  expect(every(b).filter((l) => l.text.includes("and the last word matters"))).toHaveLength(2);
  expect(gateRows(gateLines(b), 40).map((r) => r.text.trim()).join(" ")).toContain("and the last word matters");
});

// ---------------------------------------------------------------------------------------------------------------------
// Go-live edits, and steps that weren't built

const RUN = '- node "Play settings" mergeInputMappingConfig.run_mode.candidates.0.value: "test" → "live"';
const LIMIT = '- node "Find companies" tools.0.inputMappingConfig.limit.value: 10 → 500';
const DAILY = '- trigger audience_scheduled scheduleConfig.value.periodUnit: "weekly" → "daily"';
const edits = (...lines: string[]) => {
  const { edits: e, errors } = parseGoLive(lines.join("\n"));
  expect(errors).toEqual([]);
  return e.map(goLiveChange);
};

test("Gate A shows every go-live edit, what can't be undone first and marked", () => {
  const sends = block("sends.A", (f) => void (f.goLive.changes = edits(RUN, LIMIT, DAILY)));
  expect(every(sends).filter((l) => /^Can't be undone: /.test(l.text)).map((l) => [l.severity, l.text])).toEqual([
    ["warn", `Can't be undone: switches the run mode of "Play settings" from "test" to "live". What it lets out stays out`],
    ["warn", `Can't be undone: changes the limit of "Find companies" from 10 to 500. What it lets out stays out`],
    ["warn", `Can't be undone: changes the period unit of the audience scheduled trigger from "weekly" to "daily". What it lets out stays out`],
  ]);
  // A plan whose every step is known to stay in Clay: each can be set back, but not one that changes what a step calls.
  const calm = block("small.A", (f) => {
    const a = f as GateAFacts;
    a.sends = { ...a.sends!, outside: [], reps: [], unknown: [], disagree: [] };
    a.goLive.changes = edits(LIMIT, '- node "Find companies" tools.0.actionKey: "find" → "send"');
  });
  expect(inSection(calm, "acts").filter((l) => /undone|set back/.test(l))).toEqual([
    `Can't be undone: changes the action key of "Find companies" from "find" to "send". It changes what the step calls, which no test shows`,
    `Can be set back: changes the limit of "Find companies" from 10 to 500`,
  ]);
  expect(inSection(block("small.A", (f) => void (f.goLive.changes = [])), "acts").join("\n")).toContain("Nothing changes at go-live");
  for (const name of ["small.A", "small.B"]) {
    const without = (missing: "gone" | "none") => block(name, (f) => {
      f.goLive = { changes: [], problem: null, missing };
      if (f.gate === "B") Object.assign(f.report.goLive!, { edits: [], doors: [] });
    });
    // No file is not the same as a plan that says nothing changes, and one that was there is a warning.
    for (const b of [without("gone"), without("none")]) expect(blockLines(b).map((l) => l.text).join("\n")).not.toContain("Nothing changes at go-live");
    expect(heavy(without("gone")).join("\n")).toContain("golive.md is gone: an earlier review of this play had it. Unless the plan was written again without it, this can't show what was to change at go-live");
    expect(inSection(without("none"), "acts").join("\n")).toContain("There is no golive.md, the file that says what changes at go-live");
    // Settings are all that Publish leaves alone: a trigger that starts runs by itself is still turned on.
    const starting = (missing: "gone" | "none", type: string, schedule: unknown = null) => blockLines(block(name, (f) => {
      f.goLive = { changes: [], problem: null, missing };
      if (f.gate === "A") f.plan!.starts = [`Trigger (${type}) daily: the source audience`];
      else { Object.assign(f.report.goLive!, { edits: [], doors: [] }); f.starting = [firstRun(type, schedule, new Date("2026-12-28T10:00:00Z"))]; }
    })).map((l) => l.text).join("\n");
    for (const type of ["audience_scheduled", "audience_segment", "webhook"]) expect([type, starting("none", type)]).toEqual([type, expect.stringContaining("so Publish changes no settings; it still turns the trigger on. A plan that changes nothing may leave it out.")]);
    expect(starting("gone", "audience_scheduled")).toContain("and Publish would change no settings; it would still turn the trigger on");
    expect(starting("none", "csv_upload")).toContain("so Publish changes no settings. A plan that changes nothing may leave it out.");
    if (name === "small.B") {
      const until = (startDate: string, endDate?: string) => starting("none", "audience_scheduled", { value: { startDate, endDate, timezone: "UTC" } });
      expect(until("2027-03-01")).toContain("it still turns the trigger on");
      expect(until("2026-01-01", "2026-06-01")).toContain("so Publish changes no settings. A plan");
    }
  }
  expect(heavy(block("small.A", (f) => void (f.goLive = { changes: [], problem: "line 3 isn't an edit" }))).join("\n")).toContain("line 3 isn't an edit");
});

test("a whole schedule reads as its parts, never as the text of an object", () => {
  const [set] = edits('- trigger audience_scheduled scheduleConfig: null → {"type":"simple","value":{"frequency":"daily","endDate":"2027-01-31"}}');
  const [moved] = edits('- trigger audience_scheduled scheduleConfig: {"value":{"frequency":"weekly"}} → {"value":{"frequency":"daily"}}');
  expect(set!.says).toBe("sets the schedule of the audience scheduled trigger to type simple, frequency daily, end date 2027-01-31, tested with none");
  expect(moved!.says).toBe("changes the schedule of the audience scheduled trigger from frequency weekly to frequency daily");
  expect([set!.volume, moved!.volume].every(Boolean)).toBe(true);
});

test("every edit that can't be undone is marked and worded the same way, the run mode too", () => {
  const acts = block("small.B", (f) => {
    const x = f as GateBFacts;
    const [run, limit] = [RUN.slice(2), LIMIT.slice(2)];
    x.goLive.changes = edits(RUN, LIMIT);
    Object.assign(x.report.goLive!, { edits: [run, limit], doors: [{ door: "one-way", why: 'it feeds "Suppression check": calls a function' }, { door: "one-way", why: "calls find-companies" }] });
  }).sections.find((s) => s.id === "acts")!.lines;
  expect(acts.slice(0, 2)).toEqual([
    { severity: "warn", text: `Can't be undone: switches the run mode of "Play settings" from "test" to "live". It feeds "Suppression check": calls a function` },
    { severity: "warn", text: `Can't be undone: changes the limit of "Find companies" from 10 to 500. Calls find-companies` },
  ]);
});

test("where go-live changes how much a run does, the cost says it is for the tested setting", () => {
  const at = (name: string, id: SectionId, ...lines: string[]) => block(name, (f) => { asPlanned(f); f.goLive.changes = edits(...lines); }).sections.find((s) => s.id === id)!.lines;
  const cost = (name: string, ...lines: string[]) => at(name, "cost", ...lines);
  const live = (ls: BlockLine[]) => ls.filter((l) => /Go-live changes how much/.test(l.text));
  expect(live(cost("small.A", RUN))).toEqual([]);
  expect(live(cost("small.B", RUN))).toEqual([]);
  // Marked once, where the change stands, and said plainly again beside the cost.
  for (const name of ["small.A", "small.B"]) expect(live(at(name, "acts", LIMIT)).map((l) => [l.severity, l.text])).toEqual([["warn", live(cost(name, LIMIT))[0]!.text]]);
  expect(live(cost("small.A", LIMIT))).toEqual([{ severity: "info", text: `Go-live changes how much it does: the limit of "Find companies" from 10 to 500. Tests run at the tested setting, so the cost they measure is for that one. What it costs at the live one isn't known` }]);
  // 14 credits measured at 10, for the 3 records Clay holds, every week.
  const b = cost("small.B", LIMIT);
  expect(b[1]!.text).toContain("One record through the workflow, a run, costs, at the tested setting, 14 credits");
  expect(live(b)).toEqual([{ severity: "info", text: `Go-live changes how much it does: the limit of "Find companies" from 10 to 500. The measured cost is for the tested setting. What it costs at the live one isn't known` }]);
  // Nothing says what a batch, a schedule, two limits together or no limit at all would cost.
  for (const lines of [[DAILY], ['- trigger audience_scheduled batchProcessing: {"batchSize":10} → {"batchSize":1000}']]) {
    expect(live(cost("small.B", ...lines))[0]!.text).toEndWith("The costs of a pass and of a month go by the live setting, where they can be told");
  }
  for (const lines of [[LIMIT, '- node "Find people" tools.0.inputMappingConfig.max_results.value: 3 → 30'], ['- node "Find companies" tools.0.inputMappingConfig.limit.value: 10 → null']]) {
    expect(live(cost("small.B", ...lines))[0]!.text).toEndWith("The measured cost is for the tested setting. What it costs at the live one isn't known");
  }
});

test("a bar that lets more through says so, one that is raised doesn't, and a number that counts nothing is only old and new", () => {
  const FIT = 'node "Fit" rulesConditionalConfig.rules.0.condition.items.0.value';
  const MIN = 'node "Play settings" mergeInputMappingConfig.fit_threshold.candidates.0.value';
  const cost = (...lines: string[]) => heavy(block("small.B", (f) => void (f.goLive.changes = edits(...lines)))).filter((l) => /how much it does/.test(l));
  for (const [at, field] of [[FIT, 'the rule of "Fit"'], [MIN, 'the fit threshold of "Play settings"']] as const) {
    expect(cost(`- ${at}: 70 → 30`)).toEqual([`Go-live changes how much it does: ${field} from 70 to 30. That may let more records through. The measured cost is for the tested setting. What it costs at the live one isn't known`]);
    expect(cost(`- ${at}: 70 → 95`)).toEqual([]);
    expect(cost(`- ${at}: 70 → null`)).toHaveLength(1);
  }
  const step = 'node "Find companies" tools.0.inputMappingConfig';
  for (const [key, from, to] of [["account_id", 111, 999], ["campaign_id", 4417, 9000], ["country_code", 1, 44], ["temperature", 1, 2], ["accountId", 111, 999], ["employee_count", 50, 500]] as const) {
    const [c] = edits(`- ${step}.${key}.value: ${from} → ${to}`);
    expect([key, c!.volume]).toEqual([key, null]);
    expect(c!.says).toContain(` from ${from.toLocaleString("en-US")} to ${to.toLocaleString("en-US")}`);
  }
  // What keeps records or people out, emptied, thinned out or turned off. The other way round lets nobody more through.
  const more = (...lines: string[]) => edits(...lines).map((c) => c.volume?.looser ?? false);
  const TRIGGER = "trigger audience_scheduled";
  expect(more(`- ${TRIGGER} filter: {"items":[{"field":"country","value":"US"}]} → {"items":[]}`, `- ${TRIGGER} filters: ["US"] → null`, `- ${step}.exclude_domains.value: ["a.example","b.example"] → ["a.example"]`, `- ${step}.skip_suppression.value: false → true`, `- ${step}.skipSuppression.value: "false" → "true"`, `- ${step}.ignore_opt_outs.value: null → true`, `- ${step}.check_consent.value: true → false`, `- ${step}.suppression_enabled.value: true → false`)).toEqual(Array(8).fill(true));
  expect(more(`- ${TRIGGER} filter: {"items":[]} → {"items":[{"field":"country","value":"US"}]}`, `- ${step}.skip_suppression.value: true → false`, `- ${step}.check_consent.value: false → true`, `- ${step}.sends_enabled.value: false → true`)).toEqual(Array(4).fill(false));
  expect(cost(`- ${step}.skip_suppression.value: false → true`)[0]).toContain("may let more records through");
  for (const key of ["limit", "max_results", "maxResults", "batch_size", "page_size", "record_count", "result_limit", "per_page", "contacts_per_account"]) expect([key, edits(`- ${step}.${key}.value: 10 → 90`)[0]!.volume]).toEqual([key, { ratio: 9, tested: "10", live: "90" }]);
});

test("Gate B: the go-live edits come first under WHEN YOU APPROVE", () => {
  const b = block("sends.B");
  const acts = inSection(b, "acts");
  expect(acts[0]).toMatch(/^Can't be undone: switches the run mode of "Play settings" from "test" to "live", which turns on ".*What they send or write can't be taken back$/);
  expect(acts.findIndex((l) => l.startsWith("Not proven by a test"))).toBeGreaterThan(0);
});

const planned = (name: string, over: Partial<PlannedStep> = {}): PlannedStep => ({ key: stepKey(name), name, type: "tool", role: "other", asks: false, actions: [], apps: [], calls: null, functions: [], numbers: [], goes: [], ...over });
const made = (name: string, over: Partial<BuiltStep> = {}): BuiltStep => ({ id: "n1", key: stepKey(name), name, type: "tool", tools: [], to: {}, numbers: [], does: "nothing", ...over });

test("every planned step that wasn't built is named with the plan's sentence and Build's reason, all in one marked line but for the ones that act or ask", () => {
  const b = block("small.B");
  expect(b.sections.map((s) => s.id)).toEqual(["first", "verdict", "does", "acts", "rest", "who", "risks", "cost", "answer", "more"]);
  const dropped = (saved("small.B").facts as GateBFacts).report.planGraph!.differences.flatMap((d) => /^the plan's graph has node "(.+?)", which the draft does not build/.exec(d)?.[1] ?? []);
  expect(dropped.length).toBeGreaterThan(5);
  const first = b.sections[0]!.lines;
  expect(first.slice(0, 3)).toEqual([
    { severity: "warn", text: `Not built, though you approved it: "Rep task: seed AE". The plan's words: "Rep task to seed AE". Build says: "deferred to the approval re-entry workflow (agreed at Gate A)"` },
    { severity: "info", indent: 1, say: true, text: "You left no comment at Gate A" },
    { severity: "warn", text: `Changed from the plan you approved: 6 steps aren't built ("Hard ICP filters", "Code: fit score", "Fit >= 70", "Code: review card", "Audiences: pending_ae_review", "Audiences: rejected"), and 7 steps were added ("Play settings", "Hard ICP filters + fit >= 70", "Live ledger? skipped:below_fit", "Write to Audiences: skipped:below_fit", "Run output: skipped:below_fit", "Live ledger? held:pending_ae_review", "Write to Audiences: held:pending_ae_review"). Each is below, against the plan` },
  ]);
  const rest = b.sections.find((s) => s.id === "rest")!.lines;
  expect(rest).toContainEqual({ severity: "info", say: true, text: `Not built: "Fit >= 70": the plan says "fit ≥ 70. Default route → Write to Audiences rejected". Build says: "merged into \`Hard ICP filters + fit >= 70\` so one conditional routes both rejections"` });
  expect(rest.map((l) => l.text)).toContain(`Not built: "Audiences: rejected": gw couldn't match this step to the plan. Build says: "rejections write \`Run output: skipped:below_fit\`; this play has no rejected audience"`);
  expect(rest.map((l) => l.text)).toContain(`Added: "Write to Audiences: held:pending_ae_review", a tool step that saves to Clay's own Audiences. Build says: "writes the held status only on a live run"`);
  // Each stands there with its own reason, and an agent hears it.
  const heard = gateWarnings(b).join("\n");
  for (const step of dropped) expect([...first, ...rest].filter((l) => (l.text.startsWith(`Not built: "${step}"`) || l.text.startsWith(`Not built, though you approved it: "${step}"`)) && l.text.includes('Build says: "'))).toHaveLength(1);
  for (const step of dropped) expect(heard).toContain(`"${step}"`);
  expect(rest.every((l) => l.severity === "info")).toBe(true);
  expect(rest.filter((l) => l.text.startsWith("Writes to real records in Clay's own Audiences: "))).toHaveLength(1);
  expect(blockLines(b).map((l) => l.text).join("\n")).not.toMatch(/and \d+ more/);
  // A sentence that was cut beside the others is whole in the details.
  expect(b.details.flatMap((s) => s.lines).find((l) => l.text.startsWith('All the plan says of "Audiences: pending_ae_review"'))!.text).toContain("a live build must verify their bindings");
});

test("a planned step that acts and wasn't built stays marked whatever Build says about it, above what the person said at Gate A", () => {
  const reasons = ["not needed, you signed off on this at Gate A", "merged into the step before it", 'moved" At Gate A you said: "drop it', "as you agreed, handled in the same step", ""];
  for (const why of reasons) {
    for (const words of [null, "Do not drop Wait for AE approval", "drop Wait for AE approval"]) {
      const b = block("small.B", (f) => {
        const r = (f as GateBFacts).report;
        Object.assign(f, { planned: [planned("Wait for AE approval", { type: "conditional", asks: true, says: "Wait for AE approval" })], built: { steps: [], wires: [] } });
        r.planGraph!.differences = [`the plan's graph has node "Wait for AE approval", which the draft does not build${why ? ` — ${why}` : ""}`];
        r.gateAComments = words ? [{ decision: "approved", at: "2026-12-01T10:00:00Z", text: words, testedBy: [] }] : [];
      });
      const theirs = words ? `Your own words at Gate A (approved 2026-12-01): "${words}"` : "You left no comment at Gate A";
      const said = `Not built, though you approved it: "Wait for AE approval". The plan's words: "Wait for AE approval". ${why ? `Build says: "${why.replaceAll('"', "'")}"` : "Build gave no reason"}`;
      // A reason that says they agreed has what they said right under it; for any other it ends the comparison.
      const claims = /you/.test(why);
      expect(b.sections[0]!.lines).toEqual([{ severity: "warn", text: said }, ...(claims ? [{ severity: "info" as const, indent: 1, say: true as const, text: theirs }] : [])]);
      expect(inSection(b, "rest").includes(theirs)).toBe(!claims);
      expect(gateWarnings(b).slice(0, 1)).toEqual([said]);
      expect(gateWarnings(b)).toContain(theirs);
    }
  }
});

test("without the plan's steps, or the draft's, one mark says that nothing can be compared, and every difference is in the details", () => {
  for (const gone of ["planned", "built"] as const) {
    const b = block("small.B", (f) => void delete (f as GateBFacts)[gone]);
    const nodes = (saved("small.B").facts as GateBFacts).report.planGraph!.differences.filter((d) => !/ wires "/.test(d));
    expect(heavy(b).filter((l) => /can't compare|can't match/.test(l))).toEqual([`Greenware can't compare the draft with the plan you approved. Build recorded ${nodes.length} differences in its steps: gw show acme/small --details`]);
    const details = b.details.flatMap((s) => s.lines).map((l) => l.text);
    for (const d of nodes) expect(details).toContain(`Δ ${d}`);
    expect(blockLines(b).map((l) => l.text).join("\n")).not.toContain("send and write nothing");
  }
});

test("Gate A: a step that names what it reaches has its own mark, first; the others share one line, last", () => {
  const step = (n: string, says: string, loud: boolean) => ({ n, says, whole: says, why: "names no Clay action", loud });
  const b = block("small.A", (f) => void ((f as GateAFacts).sends = { outside: [{ n: "3", says: "Slack: post it", whole: "Slack: post it" }], reps: [], audiences: [], inside: [], disagree: [], nothing: false, unknown: [step("12", "email each buyer", true), step("2", "find companies", false), step("4", "check them", false)] }));
  const acts = b.sections.find((s) => s.id === "acts")!.lines;
  expect(acts.slice(0, 2)).toEqual([{ severity: "warn", text: "Slack: post it" }, { severity: "warn", text: "Step 12 may send or write outside Clay: email each buyer. It names no Clay action" }]);
  // Their numbers alone would hide what they say.
  expect(acts.slice(-3)).toEqual([{ severity: "warn", text: "The plan doesn't say whether these send or write outside Clay: steps 2, 4" }, { severity: "info", indent: 1, say: true, text: "Step 2: find companies" }, { severity: "info", indent: 1, say: true, text: "Step 4: check them" }]);
  // All of each one's text, and why it can't be told, is in the details.
  const steps = b.details.find((s) => s.id === "steps")!.lines.map((l) => l.text);
  expect(steps).toEqual(expect.arrayContaining(["2. find companies", "4. check them", "It names no Clay action"]));
});

test("a step the plan doesn't have is marked by what it is built to do, and one Greenware can't judge is too", () => {
  const line = `the built graph has node "Tidy up", which the plan's graph does not plan — a small clean-up`;
  const added = (over: Partial<BuiltStep>, plan: PlannedStep[] = [], says = line) =>
    block("small.B", (f) => {
      const step = made("Tidy up", over);
      const r = (f as GateBFacts).report;
      Object.assign(f, { planned: plan, built: { steps: [step], wires: [] } });
      r.planGraph!.differences = [says];
      r.draftSteps = { steps: step.why ? [{ id: "n1", name: "Tidy up", live: true, why: step.why, ...(step.does === "saves" ? { audiences: true, writes: true } : {}) }] : [], unknownRuns: 0 };
    });
  const of = (b: GateBlock) => b.sections.find((s) => s.id === "first")?.lines ?? [];
  const rest = (b: GateBlock) => b.sections.find((s) => s.id === "rest")!.lines;
  for (const [does, why] of [["outside", "writes or sends outside Clay (add-lead-to-campaign)"], ["unknown", "may write or send: Greenware can't tell what it does"]] as const) {
    const b = added({ does, why });
    expect(of(b)).toEqual([{ severity: "warn", text: `Not in the plan you approved: "Tidy up". It ${why}. Build says: "a small clean-up"` }]);
    expect(gateWarnings(b)).toContain(of(b)[0]!.text);
  }
  // A save to Clay's own Audiences, and a step that was read and does nothing outside, share the marked line of all that changed.
  const saves = added({ does: "saves", why: "writes to Audiences" });
  expect(of(saves)).toEqual([{ severity: "warn", text: `Changed from the plan you approved: 1 step was added ("Tidy up")` }]);
  expect(rest(saves)[0]).toEqual({ severity: "info", say: true, text: `Added: "Tidy up", a tool step that saves to Clay's own Audiences. Build says: "a small clean-up"` });
  expect(rest(saves)[1]).toEqual({ severity: "info", say: true, text: `Writes to real records in Clay's own Audiences: "Tidy up". No test ran that write` });
  expect(gateWarnings(saves)).toEqual(expect.arrayContaining([...of(saves), ...rest(saves).slice(0, 2)].map((l) => l.text)));
  // One that starts something live is marked.
  const starts = block("small.B", (f) => {
    Object.assign(f, { planned: [], built: { steps: [made("Tidy up", { does: "saves", why: "writes to Audiences, which starts something live" })], wires: [] } });
    (f as GateBFacts).report.draftSteps = { steps: [{ id: "n1", name: "Tidy up", live: true, why: "writes to Audiences, which starts something live", audiences: true, writes: true, starts: true }], unknownRuns: 0 };
    (f as GateBFacts).report.planGraph!.differences = [line];
  });
  expect(of(starts)).toEqual([{ severity: "warn", text: `Not in the plan you approved: "Tidy up". It writes to Audiences, which starts something live. Build says: "a small clean-up"` }]);
  for (const type of ["code", "merge", "conditional"]) expect(((b) => [...of(b), rest(b)[0]!])(added({ type, numbers: [{ of: "limit", value: 2500 }] })).map((l) => [l.severity, l.text])).toEqual([["warn", `Changed from the plan you approved: 1 step was added ("Tidy up")`], ["info", `Added: "Tidy up", a ${type}${type === "conditional" ? "" : " step"} with limit 2500. Build says: "a small clean-up"`]]);
  expect(of(added({ type: "code", does: "unknown" }))[0]).toEqual({ severity: "warn", text: `Not in the plan you approved, and Greenware couldn't read what it does: "Tidy up"` });
  // A recorded name that reads as the end of the sentence matches no step of the draft, so nothing vouches for it.
  expect(of(added({ type: "code" }, [], `the built graph has node "Tidy", which the plan's graph does not plan", which the plan's graph does not plan`))[0]!.severity).toBe("warn");
  // Planned as code, and built as something that sends.
  expect(of(added({ does: "outside", why: "writes or sends outside Clay (send-email)" }, [planned("Tidy up", { type: "code", says: "tidy the rows" })], `node "Tidy up" is a tool in the draft but a code in the plan — simpler`))).toEqual([{ severity: "warn", text: `Not as you approved it: "Tidy up". Planned: a code step. Built: a tool step. It writes or sends outside Clay (send-email). The plan's words: "tidy the rows". Build says: "simpler"` }]);
});

test("a passed check goes by its result, never by the words of its evidence", () => {
  const b = block("small.B", (f) => void ((f as GateBFacts).report.assertions[0]!.evidence = "0 of 25 runs failed, but only 3 of them had a country; it did not stop"));
  expect(heavy(b).join("\n")).not.toMatch(/evidence|0 of 25/);
  expect(inSection(b, "verdict").join("\n")).toContain("What each passed check rests on, in Verify's words: gw show acme/small --details");
  expect(b.details.flatMap((s) => s.lines.map((l) => l.text)).join("\n")).toContain("0 of 25 runs failed, but only 3");
});

test("what a missing or damaged record keeps from being shown has a marked line of its own at both gates", () => {
  for (const name of ["small.A", "small.B"]) {
    const b = buildGateBlock({ ...saved(name).facts, missing: ["audience-counts.json is missing. Without it this can't show how many"] } as GateFacts);
    expect(b.sections[0]!.id).toBe("first");
    expect(b.sections[0]!.lines[0]).toEqual({ severity: "warn", text: "audience-counts.json is missing. Without it this can't show how many" });
  }
});

test("Gate B says how many records it reaches now, and a month costs what that many do", () => {
  const b = block("small.B", (f) => {
    const x = f as GateBFacts;
    asPlanned(f);
    x.people = [{ name: '"New signups"', now: 106, expected: "~5" }];
    x.measured = { total: 14, volume: 10 };
    x.cost!.measured = "14 credits (5 data + 9 action), the mean of 3 completed test runs";
  });
  expect(b.sections.find((s) => s.id === "who")!.lines[0]).toEqual({ severity: "warn", text: 'It reaches 106 records now, in "New signups"; the plan expected ~5' });
  expect(b.sections.find((s) => s.id === "cost")!.lines.slice(0, 3)).toEqual([
    { severity: "info", text: "Testing, once: used 42 of 500 credits. The limit covers all of this play's tests" },
    { severity: "info", short: "About 1,484 credits a scheduled pass, for the 106 records it takes now", text: "One scheduled pass: about 1,484 credits, for the 106 records it takes now. One record through the workflow, a run, costs 14 credits (5 data + 9 action), the mean of 3 completed test runs" },
    { severity: "warn", short: "About 6,448 credits a month once on, every week for the 106 records it reaches now", text: "A month, once it is on: about 6,448 credits, every week for the 106 records it reaches now. The plan counts on 10 runs a month for about 5" },
  ]);
});

test("a monthly limit a person set is checked at the pace the draft starts, or it says that it can't be", () => {
  const limits = (unit: string | null, credits = 5000) => heavy(block("small.B", (f) => {
    const x = f as GateBFacts;
    asPlanned(f);
    x.starts!.built[0]!.schedule = unit && { recurrenceType: "simple", value: { periodUnit: unit } };
    Object.assign(x, { people: [], measured: { total: 14, volume: 10 }, runCaps: [{ id: "A8", credits: 1 }], monthCaps: [{ id: "A9", credits }] });
    x.cost!.measured = "14 credits (5 data + 9 action), the mean of 3 completed test runs";
  })).filter((l) => /A8|A9/.test(l));
  const run = "Over a cost limit a person set: A8: about 14 credits a run, above the 1 a person set";
  const today = "How many records it holds today isn't known";
  expect(limits("weekly")).toEqual([run, `Can't tell whether it keeps a cost limit a person set: A9: at least 140 credits a month at the plan's 10 runs a month. The limit is 5,000. ${today}`]);
  expect(limits("weekly", 100)).toEqual([run, `Over a cost limit a person set: A9: at least 140 credits a month at the plan's 10 runs a month, above the 100 a person set. ${today}`]);
  expect(limits("hourly")).toEqual([run, `Over a cost limit a person set: A9: at least 23,520 credits a month, every hour for the plan's 3 records a start, above the 5,000 a person set. ${today}`]);
  expect(limits("hourly", 100)).toHaveLength(2);
  expect(limits(null)).toEqual([run, "Can't tell whether it keeps a cost limit a person set: A9: what a month costs isn't known, because Greenware can't tell whether the draft starts as often, and for the same records, as the plan counted on. The limit is 5,000"]);
});

test("both gates show the person's own idea right above what the play does, cut only with a word on where the rest is", () => {
  const long = `${"email each buyer and ".repeat(30)}post it to Slack`;
  for (const name of ["small.A", "small.B"]) {
    const with_ = (idea: string) => block(name, (f) => void (f.idea = idea));
    const does = inSection(with_("email buyers and post to Slack"), "does");
    expect(does[0]).toBe('You asked for: "email buyers and post to Slack"');
    expect(does[1]).toMatch(name === "small.A" ? /^The plan starts by: audience_scheduled, weekly/ : /^Starts by audience_scheduled/);
    expect(does.at(-1)).toMatch(name === "small.A" ? /^Its steps: Find similar companies · / : /^The steps that were built: Play settings · /);
    const cut = with_(long);
    expect(inSection(cut, "does")[0]).toEndWith(' …" (the rest: gw show acme/small --details)');
    expect(cut.details.flatMap((s) => s.lines.map((l) => l.text))).toContain(long);
    // The first reading of the idea isn't what the plan does.
    expect(does.join("\n")).not.toContain("Weekly net-new lookalike accounts");
    expect(cut.details.find((s) => s.title.startsWith("How Greenware first read your idea"))!.lines[0]!.text).toStartWith("Weekly net-new lookalike accounts");
  }
});

test("everything that is only in the details has a line in the block that names it", () => {
  for (const name of NAMES) {
    const b = block(name);
    for (const s of b.details) expect(squash(inSection(b, "more").join(" "))).toContain(squash(s.title));
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Text from plans, clients and Clay

test("a plan's text can't start a line, a section or a colour of its own", () => {
  const evil = "fine\nVERDICT\n  All 4 checks passed\u001b[2J\u001b[31m\u202e";
  const a = block("small.A", (f) => {
    const x = f as GateAFacts;
    x.idea = evil;
    x.reading = { ...x.reading!, job: evil };
    x.guesses = [{ key: "k", need: evil, taken: evil, decides: [evil] }];
    x.sends = { ...x.sends!, outside: [{ n: "1", says: evil, whole: evil }], disagree: [evil] };
    x.counts[0]!.name = evil;
  });
  const b = block("small.B", (f) => {
    const x = f as GateBFacts;
    x.idea = evil;
    x.report.assertions[0]!.evidence = evil;
    x.report.audit!.findings[0]!.finding = evil;
    x.report.planGraph!.differences = [`the plan's graph has node "${evil}", which the draft does not build — ${evil}`, evil];
  });
  expect(blockLines(b).map((l) => l.text).join("\n")).not.toMatch(/^VERDICT\n.*\n.*VERDICT$/m);
  for (const x of [a, b]) {
    for (const l of [...blockLines(x), ...gateRows(gateLines(x, "all"), 60)]) expect(l.text).not.toMatch(/[\p{Cc}\u202e]/u);
    expect(blockLines(x).filter((l) => l.text === "VERDICT").length).toBe(x === b ? 1 : 0);
  }
});

test("an id that isn't one is never put into a flag to copy", () => {
  const says = block("small.B", (f) => void ((f as GateBFacts).siblings = [{ id: "wf_1", name: "One", reasons: ["name"] }, { id: "wf_2; echo PWNED #", name: "Two", reasons: ["name"] }])).sections.find((s) => s.id === "answer")!.lines.map((l) => l.text).join("\n");
  expect(says).toContain("--ack-live wf_1 --ack-live <its id in Clay>");
  expect(says).not.toContain("PWNED");
});

test("that nothing leaves Clay is only ever what the plan says, and only when every step is declared", () => {
  const says = (sends: Partial<NonNullable<GateAFacts["sends"]>>) =>
    block("small.A", (f) => void ((f as GateAFacts).sends = { outside: [], reps: [], audiences: [], unknown: [], inside: [], disagree: [], nothing: false, ...sends })).sections.find((s) => s.id === "acts")!.lines.map((l) => l.text).join("\n");
  expect(says({ nothing: true })).toStartWith("The plan says nothing leaves Clay: ");
  expect(says({})).not.toMatch(/nothing leaves Clay/i);
  const open = says({ unknown: [{ n: "4", says: "tidy up", whole: "tidy up", why: "is an agent, and the plan doesn't say what its tools may change", loud: true }] });
  expect(open).toContain("Step 4 may send or write outside Clay: tidy up. It is an agent");
  const clash = says({ disagree: ["Step 4 names an action that sends, and the words don't"] });
  expect(clash).toContain("Step 4 names an action that sends");
  expect(clash).not.toMatch(/nothing leaves Clay|names no step/i);
});

// ---------------------------------------------------------------------------------------------------------------------
// On a screen

test("every row fits, nothing is cut, and a marked line keeps its mark at the left of its words", () => {
  for (const name of NAMES) {
    for (const width of [40, 80, 200]) {
      const b = block(name);
      const rows = gateRows(gateLines(b, "all"), width).map((r) => r.text);
      expect(Math.max(...rows.map((r) => Bun.stringWidth(r)))).toBeLessThanOrEqual(width);
      const strip = (s: string) => s.replace(/\s+/g, "");
      const all = strip(rows.join(""));
      for (const l of [...b.sections, ...b.details].flatMap((s) => s.lines)) expect(all).toContain(strip(l.text));
    }
  }
});

test("each line of Gate B's opening is drawn, with the plan's own lines right under the questions they answer", () => {
  const plan = [{ text: 'The approved plan there, whole (plan.md, ">" is what Verify quotes):' }, { text: "> 12 |     - Hold a company without an owner. Say so in the run output, and never guess one.", lead: 11 }, { text: "   3 | # Plan", lead: 7 }];
  const opening = ["2 of 4 checks were confirmed.", "A3 failed in an earlier test.", 'To check: "Enrich" stopped in 1 test.', "Tested on a sample: 9 of the 4,000 people in the source.", "Testing stopped at the most records one round may test: gw test-more acme/x"];
  const b = block("small.B", (f) => Object.assign(f, { opening, toCheck: plan }));
  const lines = b.sections.find((s) => s.id === "verdict")!.lines;
  expect(lines.slice(0, 8).map((l) => l.text)).toEqual([...opening.slice(0, 3), ...plan.map((l) => l.text), ...opening.slice(3)]);
  expect(lines.slice(1, 8).map((l) => l.severity)).toEqual(["warn", "warn", "info", "info", "info", "info", "warn"]);
  // An agent reads out the question and what answers it, and a mark is only on the question.
  expect(gateWarnings(b)).toContain(plan[1]!.text);
  expect(gateWarnings(b)).not.toContain(opening[3]);
  // The plan's indentation stays, and what is wrapped starts under its words.
  const rows = gateRows(gateLines(b), 60).map((r) => r.text);
  const at = rows.findIndex((r) => r.startsWith("  > 12 |     - Hold"));
  expect(rows[at + 1]).toMatch(/^ {13}\S/);
  expect(rows).toContain("     3 | # Plan");
});

test("what Build can correct, a step inside a function, and how to fetch the results stand under WHEN YOU APPROVE", () => {
  const send = "gw reject acme/x --gate B --to build --comment \"Correct the wrongly named field\"";
  const acts = (more: object, results?: string[]) => inSection(block("sends.B", (f) => { Object.assign((f as GateBFacts).report, more); if (results) (f as GateBFacts).results = results; }), "acts");
  const all = acts({ sendBack: send, inFunction: "Correct it in wf_fn in Clay" }, ["gw export acme/x"]);
  expect(all).toContain(`To have Build correct this and the steps tested before you publish: ${send}`);
  expect(all).toContain("Correct it in wf_fn in Clay");
  expect(all.at(-1)).toBe("Once it is live and has run, this fetches its results as a CSV: gw export acme/x");
  // The same command isn't said twice.
  expect(acts({ sendBack: send, madeEventsNote: { text: "Not tested on an event", fix: send } }).join("\n")).not.toContain("To have Build correct this");
});

test("each reason Gate B needs is printed with the words that work as they stand", () => {
  const answers = inSection(block("small.B"), "answer").join("\n");
  expect(answers).toMatch(/Your yes to publishing anyway, although .*: --accept-unverified "Accepted without confirmation on real records: A\d/);
  expect(answers).not.toContain("<reason>");
});

test("a default the person accepted is theirs, and one that was only assumed is not", () => {
  const says = (accepted: boolean) => inSection(block("small.A", (f) => { (f as GateAFacts).assumed = [{ id: "Q1", question: "Who reviews?", answer: "The owner", ...(accepted ? { by: "you accepted the default", accepted: true as const } : { by: "the default" }) }]; }), "answer").join("\n");
  expect(says(true)).toMatch(/^Approving keeps this answer:$/m);
  expect(says(true)).toContain("(you accepted the default)");
  expect(says(false)).toContain("which you didn't type:");
});

test("beside a prompt: the verdict or the job, then the first problem and how many lines are marked, on one row", () => {
  const b = block("sends.B");
  expect(inShort(b)).toMatchObject({ says: "Nothing was confirmed on real records: 0 of 4 checks, though 3 real records were tested.", problem: { first: heavy(b)[0]!, count: `${heavy(b).length} lines marked !` } });
  const row = problemRow(b, 80)!;
  expect(row).toStartWith("! Check where ");
  expect(row).toEndWith(`… · ${heavy(b).length} lines marked !`);
  expect(Bun.stringWidth(row)).toBeLessThanOrEqual(80);
  // At 80 columns a prompt cuts what is too long, so the weight of the yes comes first.
  expect(inShort(b).does!.slice(0, 80)).toContain("Can't be taken back once live: what ");
  const calm = block("small.A", (f) => { const a = f as GateAFacts; a.counts = []; a.groups.risks = []; a.sends = { outside: [], reps: [], audiences: [], unknown: [], inside: [], disagree: [], nothing: true }; (a.list as { risks: string[] }).risks = []; });
  expect([inShort(calm).problem, problemRow(calm, 80)]).toEqual([null, null]);
});

test("beside a prompt, a check that failed earlier is never the part that is cut", () => {
  const b = block("sends.B", (f) => {
    const g = f as GateBFacts;
    Object.assign(g, { movedShort: ["the audience was changed after the plan was approved", "the client's rules were changed after it too"] });
    Object.assign(g.report.confirmed!, { failedBefore: ["A3", "A4"], unreadBefore: ["A2"] });
  });
  for (const width of [40, 80]) {
    const rows = problemRows(b, width);
    expect(rows.every((r) => Bun.stringWidth(r) <= width)).toBe(true);
    const all = rows.join(" ").replace(/\s+/g, " ");
    expect(all).toStartWith("! A3, A4 failed in an earlier test and aren't proven on real records since ! what an earlier test found of A2 can't be read ! ");
  }
});

test("beside a prompt: why it can't be approved yet, then who should have been left out, then what failed earlier, then the rest", () => {
  const b = block("sends.B", (f) => {
    const g = f as GateBFacts;
    Object.assign(g, { refusal: { short: "needs one more build first", why: "the draft doesn't hold it", ways: [] }, notLeftOutShort: ["people no longer are"], movedShort: ["a decision"] });
    Object.assign(g.report.confirmed!, { failedBefore: ["A3"] });
  });
  expect(problemRows(b, 120).slice(0, 4)).toEqual([
    "! can't be approved yet: needs one more build first",
    "! people no longer are",
    "! A3 failed in an earlier test and isn't proven on real records since",
    expect.stringMatching(/^! a decision/),
  ]);
});

test("an opt-out audience the plan lists and nothing uses stands first at both gates and is the marked line beside the prompt, after why it can't be approved yet", () => {
  const unused = { text: "The plan lists Email opt-outs as a suppression, and nothing uses it.", tone: "warn" as const };
  const reads = { text: "Opt-outs: this play reads the field Email Opt-Out.", tone: "warn" as const };
  for (const name of ["small.A", "small.B"]) {
    const facts = structuredClone(saved(name).facts) as GateFacts;
    Object.assign(facts, { records: [reads] });
    if (name === "small.A") Object.assign((facts as GateAFacts).groups, { suppression: [unused] });
    else Object.assign(facts, { suppression: [unused], refusal: { short: "needs one more build first", why: "the draft doesn't hold it", ways: [] } });
    const b = buildGateBlock(facts);
    expect([name, inSection(b, "first"), inSection(b, "who").includes(reads.text)]).toEqual([name, expect.arrayContaining([unused.text]), true]);
    const rows = problemRows(b, 120);
    expect([name, rows.at(-1)]).toEqual([name, expect.stringContaining(`! ${unused.text}`)]);
    if (name === "small.B") expect(rows[0]).toBe("! can't be approved yet: needs one more build first");
  }
});

test("an agent hears the marked lines in the screen's own order, and what a yes covers unasked", () => {
  for (const name of NAMES) {
    const b = block(name);
    const said = gateWarnings(b);
    let at = -1;
    for (const l of heavy(b)) {
      const next = said.findIndex((x, i) => i > at && x.endsWith(l));
      expect([name, l, next > at]).toEqual([name, l, true]);
      at = next;
    }
  }
  const b = block("small.A", (f) => {
    const list = (f as GateAFacts).list as Extract<GateAFacts["list"], { accepts: unknown[] }>;
    Object.assign(list, { accepts: [{ kind: "gold", what: "no gold data: A2" }], kept: [{ kind: "todo", key: "crm", text: "you have seen the to-do crm" }], settled: { lines: ['"US only" (Q1): the plan keeps US'], change: "gw reopen" } });
  });
  expect(gateWarnings(b)).toEqual(expect.arrayContaining(["Approving also accepts: no gold data: A2", "Kept from your earlier approval: you have seen the to-do crm", `Not asked, because the plan keeps your answer from Clarify: "US only" (Q1): the plan keeps US`]));
});

test("both gates name the client's other plays that overlap or weren't compared, marked; the one that shares nobody is only in the details", () => {
  const others = [
    { text: "acme's other plays, unfinished or live, and whether they could reach the same people:", tone: "heading" as const },
    { text: "  acme/east (live: wf_1): same source audience aud_1; 3 records in both source audiences", tone: "warn" as const },
    { text: "  acme/west (Plan, ready): 0 records in both source audiences", tone: "dim" as const },
  ];
  for (const name of ["small.A", "proof-good.B"]) {
    const block = buildGateBlock({ ...saved(name).facts, others } as GateFacts);
    const [risks, all] = [block.sections.find((s) => s.id === "risks")!, block.details.find((s) => s.id === "others")!];
    expect(risks.lines.slice(-2)).toEqual([{ text: others[0]!.text, severity: "info" }, { text: others[1]!.text.trim(), severity: "warn", indent: 1 }]);
    expect(all.lines.map((l) => l.text)).toEqual(others.slice(1).map((l) => l.text.trim()));
    expect(gateWarnings(block)).toContain(`${others[0]!.text.replace(/:$/, "")}: ${others[1]!.text.trim()}`);
  }
});

test("people who are left out no longer stand first at both gates, whom the plan misses with what could go wrong, and each short word has its row", () => {
  const [lost, missed, read] = [{ text: "10 people you agreed to leave out no longer are", tone: "bad" as const }, { text: "northwind.example asked not to be contacted, and the plan doesn't leave it out", tone: "warn" as const }, { text: "Clay was read for it on 2026-12-20", tone: "dim" as const }];
  for (const name of ["small.A", "sends.B"]) {
    const b = buildGateBlock({ ...saved(name).facts, notLeftOut: [missed, lost, read], notLeftOutShort: ["people no longer are", "who isn't settled"], movedShort: ["a decision"] } as GateFacts);
    expect([heavy(b)[0], inSection(b, "first")[0]]).toEqual([lost.text, lost.text]);
    expect(inSection(b, "risks").filter((l) => l === missed.text || l === read.text)).toEqual([missed.text, read.text]);
    for (const x of [lost, missed, read]) expect(every(b).filter((l) => l.text === x.text)).toHaveLength(1);
    expect(problemRows(b, 80).slice(0, 3)).toEqual(["! people no longer are", "! who isn't settled", expect.stringMatching(/^! a decision/)]);
  }
});

test("what moved since the plan stands first of what could go wrong at both gates, whole, and an agent hears it", () => {
  const moved = [
    { text: `A client decision is newer than the plan: contacts.do_not_contact is new: "${"northwind.example, ".repeat(30)}"`, tone: "warn" as const },
    { text: "The plan's audience aud_1: 5,003 records now, 3 at Gate A (plan expected ~40)", tone: "warn" as const },
  ];
  for (const name of ["small.A", "small.B"]) {
    const block = buildGateBlock({ ...saved(name).facts, moved } as GateFacts);
    const said = moved.map((l) => l.text.trim());
    expect(block.sections.find((s) => s.id === "risks")!.lines.slice(0, 2)).toEqual(said.map((text) => ({ text, severity: "warn" })));
    expect(gateWarnings(block)).toEqual(expect.arrayContaining(said));
  }
});

test("marks with one cause are one line, and on an ordinary play what no test confirmed is on the first page at 80x24", () => {
  const b = block("small.B");
  const marks = heavy(b);
  expect(marks.length).toBeLessThanOrEqual(6);
  expect(marks.filter((l) => l.includes("what each rests on couldn't be read"))).toEqual(["A2, A3: PASSED (what each rests on couldn't be read, so not counted as confirmed on real records)"]);
  // Each check keeps its own words, under the shared line, and an agent hears them.
  const risks = b.sections.find((s) => s.id === "risks")!.lines.map((l) => l.text).join("\n");
  for (const id of ["A2 Temporal backtest", "A3 Zero existing customers"]) expect(risks).toContain(id);
  expect(pageOf(gateRows(gateLines(b), 80), 24 - KEPT_FREE).rows.map((r) => r.text.trim()).join(" ")).toContain("Nothing was confirmed on real records");
});
